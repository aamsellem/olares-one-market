"""Aéris built-in ComfyUI extension.

Diffusers-format LoRAs for MiniMax H3 (e.g. NVIDIA's Open-H3-Regenerate-2K: `transformer.transformer_blocks.N.attn.to_q`)
name the attention projections separately, while ComfyUI's H3 fuses them in `qkv_proj`. ComfyUI's LoRA key map only
knows its own names for H3, so those LoRAs load as "not found". This adds the Diffusers names, with q/k/v mapped to
their third of `qkv_proj` (ComfyUI's offset patches), so such LoRAs work with the stock LoraLoaderModelOnly.

It also adds "Aeris Trim Border": crops the plain margin around a picture (H3 lays a character sheet's panels out in a
box in the middle of the frame, whatever the prompt says), keeping a small margin.

"Aeris H3 Carry" / "Aeris H3 Trim Start" continue an H3 take: the take's last frames and sound open the new run as
frozen latents (re-encoded: the H3 VAE encodes independent 17-frame clips, so the tail encodes to the same tokens),
the first new frame is anchored on the take's last frame, and the replayed frames are cut from the result. Same
technique as KadoBOT/ComfyUI-H3-Continuity-Studio (MIT), reimplemented on the core MiniMax H3 nodes.

"Aeris Remake Conditioning" / "Keyframe Until" / "Noise" run Viggle Remake (H3 LoRAs that re-shoot a clip with
another actor or an edited scene). Adapted from Viggle AI's ComfyUI nodes (Apache-2.0, Copyright 2026 Viggle AI,
https://huggingface.co/Viggle/Viggle-Remake): same conditioning, keyframe release and noise order; Aéris adds the
length taken from the source (frames = 0) and writes MiniMax H3's six-section prompt from a plain description when
the prompt is not already in that format. Powered by Viggle Remake.

"Aeris Kandinsky ImageSR 2.0" upscales a picture ×2 / ×4 in one diffusion step. Ported from kandinskylab/kandinsky-image-sr
(MIT, Copyright (c) Kandinsky Lab), on Diffusers' Kandinsky 5 modules (Apache-2.0); the bundled VAE is FLUX.1's (Apache-2.0).

"Aeris Fit Pixels" shrinks a picture to at most N megapixels (never enlarges it). "Aeris Patch Back" keeps an edit only
where it removed something: it finds the areas where the edited picture differs from the original (tolerant to the
pixel or two an edit model drifts, kept to the zones whose brightness the edit shifted one way, with a lower threshold on
smooth areas such as a sky), and pastes the edit there only, so the rest of the picture keeps its original pixels.
"Aeris Zone Crop" / "Aeris Zone Paste" edit up to two groups of marks again on full-resolution crops of a big picture, and
"Aeris Save Mask" writes the final mask next to the result for the viewer. Used by "Remove a watermark".
"""
import logging
import os
import re

import comfy.lora

log = logging.getLogger("aeris")
_ORIG = comfy.lora.model_lora_keys_unet

PART = {"attn.to_out.0": "attn.out_proj", "ff.net.0.proj": "mlp.fc1", "ff.net.2": "mlp.fc2"}
QKV = ("attn.to_q", "attn.to_k", "attn.to_v")


def diffusers_h3_keys(sd_shapes: dict) -> dict:
    """{diffusers lora key: comfy key or (comfy key, (dim, offset, size))} from the model's {key: shape}."""
    out = {}
    for k, shape in sd_shapes.items():
        m = re.match(r"^diffusion_model\.(blocks|token_refiner\.blocks)\.(\d+)\.(attn\.qkv_proj|attn\.out_proj|mlp\.fc1|mlp\.fc2)\.weight$", k)
        if not m:
            continue
        group, n, part = m.groups()
        prefix = f"transformer.{'transformer_blocks' if group == 'blocks' else 'token_refiner.refiner_blocks'}.{n}"
        if part == "attn.qkv_proj":
            third = shape[0] // 3
            for i, name in enumerate(QKV):
                out[f"{prefix}.{name}"] = (k, (0, i * third, third))
        else:
            name = next(d for d, c in PART.items() if c == part)
            out[f"{prefix}.{name}"] = k
    return out


def model_lora_keys_unet(model, key_map={}):
    key_map = _ORIG(model, key_map)
    try:
        import comfy.model_base
        if isinstance(model, comfy.model_base.MiniMaxH3):
            sd = model.state_dict()
            extra = diffusers_h3_keys({k: tuple(v.shape) for k, v in sd.items()})
            for k, v in extra.items():
                key_map.setdefault(k, v)
    except Exception as e:  # never break LoRA loading for other models
        log.warning("aeris: H3 diffusers LoRA keys not added: %s", e)
    return key_map


class AerisTrimBorder:
    CATEGORY = "aeris"
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                             "tolerance": ("FLOAT", {"default": 0.08, "min": 0.01, "max": 0.5, "step": 0.01}),
                             "margin": ("INT", {"default": 12, "min": 0, "max": 256})}}

    def run(self, image, tolerance, margin):
        img = image[0]  # H, W, C in 0..1; the border colour is the corners' median
        h, w = img.shape[0], img.shape[1]
        corners = img[[0, 0, h - 1, h - 1], [0, w - 1, 0, w - 1]]
        bg = corners.median(dim=0).values
        busy = (img - bg).abs().amax(dim=-1) > tolerance
        rows = (busy.float().mean(dim=1) > 0.01).nonzero()
        cols = (busy.float().mean(dim=0) > 0.01).nonzero()
        if len(rows) == 0 or len(cols) == 0:
            return (image,)
        y0, y1 = max(int(rows[0]) - margin, 0), min(int(rows[-1]) + margin + 1, h)
        x0, x1 = max(int(cols[0]) - margin, 0), min(int(cols[-1]) + margin + 1, w)
        return (image[:, y0:y1, x0:x1, :],)


H3_FPS, H3_AUDIO_FPS = 24, 40


def grid_frames(n: int) -> int:
    """Largest H3 clip length (17k + 5 frames) not above n."""
    return n - (n - 5) % 17 if n >= 5 else 0


def drop_guides_before(positive, frame):
    """Keyframe guides inside the frozen frames would fight them: drop them (an empty list must go entirely)."""
    out = []
    for embedding, meta in positive:
        kept = [kf for kf in meta.get("minimax_keyframes") or [] if kf["resolved_frame_index"] >= frame]
        meta = {k: v for k, v in meta.items() if k != "minimax_keyframes"}
        if kept:
            meta["minimax_keyframes"] = kept
        out.append([embedding, meta])
    return out


class AerisH3Carry:
    CATEGORY = "aeris"
    RETURN_TYPES = ("CONDITIONING", "LATENT")
    RETURN_NAMES = ("positive", "latent")
    FUNCTION = "run"
    DESCRIPTION = ("Opens this MiniMax H3 run with the last frames (and sound) of a previous take, frozen, so the new "
                   "frames continue its motion, positions and voice. Place between the H3 conditioning and the sampler; "
                   "cut the carried frames from the result with Aeris H3 Trim Start.")

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"positive": ("CONDITIONING",), "latent": ("LATENT",), "vae": ("VAE",),
                             "images": ("IMAGE", {"tooltip": "The previous take's frames (24 fps)."}),
                             "context_frames": ("INT", {"default": 39, "min": 5, "max": 141, "step": 17,
                                                        "tooltip": "Frames carried: 39 = 1.6 s, 90 = 3.75 s, 141 = 5.9 s."}),
                             "anchor": ("BOOLEAN", {"default": True, "tooltip": "Anchor the first new frame on the take's last frame."})},
                "optional": {"audio_vae": ("VAE",), "audio": ("AUDIO", {"tooltip": "The previous take's sound."})}}

    def run(self, positive, latent, vae, images, context_frames, anchor=True, audio_vae=None, audio=None):
        import torch
        import comfy.nested_tensor
        from comfy_extras import nodes_minimax_h3 as h3

        samples = latent["samples"]
        if (not getattr(samples, "is_nested", False) or len(samples.tensors) != 2 or samples.tensors[0].ndim != 5
                or samples.tensors[0].shape[1] != 24):
            raise ValueError("Aeris H3 Carry expects a MiniMax H3 audio+video latent")
        if "noise_mask" in latent:
            raise ValueError("Aeris H3 Carry: the latent already has a noise mask")
        video, sound = samples.tensors
        ctx = grid_frames(min(context_frames, images.shape[0]))
        if ctx < 5:
            raise ValueError(f"Aeris H3 Carry: the previous take has only {images.shape[0]} frames")
        tokens = h3.video_latent_t(ctx)
        if tokens >= video.shape[2]:
            raise ValueError(f"Aeris H3 Carry: this run must be longer than the {ctx} carried frames")
        width, height = video.shape[4] * 16, video.shape[3] * 16
        z = vae.encode(h3._resize(images[-ctx:], width, height, "center"))
        if z.shape[2] != tokens:
            raise ValueError(f"Aeris H3 Carry: {ctx} frames encoded to {z.shape[2]} latents, expected {tokens}")
        video = video.clone()
        video[:, :, :tokens] = z[:1].to(device=video.device, dtype=video.dtype)
        video_mask = torch.ones((1, 1) + tuple(video.shape[2:]), device=video.device)
        video_mask[:, :, :tokens] = 0
        sound_mask = torch.ones((1, 1) + tuple(sound.shape[2:]), device=sound.device)
        if audio is not None and audio_vae is not None:
            za, ta = h3._encode_ref_audio(audio_vae, audio)
            ticks = round(ctx * H3_AUDIO_FPS / H3_FPS)
            start = max(0, min(round((images.shape[0] - ctx) * H3_AUDIO_FPS / H3_FPS), ta - ticks))
            if ta >= ticks and sound.shape[-1] > ticks:
                sound = sound.clone()
                sound[..., :ticks] = za[:1, ..., start:start + ticks].to(device=sound.device, dtype=sound.dtype)
                sound_mask[..., :ticks] = 0
        out = dict(latent)
        out["samples"] = comfy.nested_tensor.NestedTensor((video, sound))
        out["noise_mask"] = comfy.nested_tensor.NestedTensor((video_mask, sound_mask))
        positive = drop_guides_before(positive, ctx)
        if anchor:  # the frozen replay does not pin the first free frame's pose
            positive = h3.MiniMaxH3AddGuide.execute(positive, out, ctx, vae=vae, image=images[-1:]).args[0]
        log.info("aeris: H3 carry of %d frames (%d latents)", ctx, tokens)
        return (positive, out)


class AerisH3TrimStart:
    CATEGORY = "aeris"
    RETURN_TYPES = ("IMAGE", "AUDIO")
    RETURN_NAMES = ("images", "audio")
    FUNCTION = "run"
    DESCRIPTION = "Cuts the frames carried by Aeris H3 Carry (and their sound) from the start of a decoded H3 run."

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"images": ("IMAGE",), "audio": ("AUDIO",),
                             "context_frames": ("INT", {"default": 39, "min": 0, "max": 141, "step": 17})},
                "optional": {"carried": ("IMAGE", {"tooltip": "The previous take's frames, to cut exactly what was carried."})}}

    def run(self, images, audio, context_frames, carried=None):
        n = grid_frames(min(context_frames, carried.shape[0])) if carried is not None else grid_frames(context_frames)
        n = min(n, images.shape[0] - 1)
        cut = round(n * audio["sample_rate"] / H3_FPS)
        return (images[n:], {**audio, "waveform": audio["waveform"][..., cut:]})


# ---------------------------------------------------------------- Viggle Remake (adapted, Apache-2.0)
REMAKE_FPS, REMAKE_AUDIO_SR, REMAKE_AUDIO_LATENT_FPS = 24, 32000, 40
REMAKE_MAX_FRAMES = 294   # 17n+5; Viggle's recommended ceiling (~12 s)


def remake_frames(available: int, wanted: int = 0) -> int:
    """The output length: `wanted` when given, else the longest 17n+5 the source covers, between 90 and 294 frames."""
    n = wanted or min(available, REMAKE_MAX_FRAMES)
    n = max(90, (n - 5) // 17 * 17 + 5)
    return n


def remake_stamps(nf: int) -> list:
    """The conditioner's 2 fps block labels for an nf-frame clip (every 12th frame, merged in pairs, mean time)."""
    idx, cursor = [], 0.0
    while round(cursor) < nf:
        if not idx or round(cursor) > idx[-1]:
            idx.append(round(cursor))
        cursor += REMAKE_FPS / 2
    t = [i / 2 for i in range(len(idx))]
    t += t[-1:] * (len(t) % 2)
    return [(t[i] + t[i + 1]) / 2 for i in range(0, len(t), 2)]


def _mmss(seconds: float) -> str:
    return "%02d:%06.3f" % (int(seconds // 60), seconds % 60)


def remake_prompt(mode: str, text: str, replaced: str, n_refs: int, frames: int) -> str:
    """MiniMax H3's six-section prompt for Viggle Remake, written from a plain description. A prompt already in that
    format (it starts with `subject_definitions:`) is used verbatim."""
    text = (text or "").strip()
    if text.lower().startswith("subject_definitions"):
        return text
    pics = [f"<Picture {i + 1}>" for i in range(n_refs)]
    pics_txt = " and ".join([", ".join(pics[:-1]), pics[-1]] if len(pics) > 2 else pics) if pics else ""
    end = _mmss(frames / REMAKE_FPS)
    frame_defs = "\n".join(f"{p} is a frame of the target video, exactly as the target video shows it at that moment." for p in pics)
    refs_ret = "\n".join(f"{p} (appears in [Shot 1]): reference - a frame of the target video; the look of <Subject 1> is taken from it." for p in pics)
    text = text.rstrip(".")
    if mode == "swap":
        who = (replaced or "the main person").strip().rstrip(".")
        return (f"subject_definitions:\n<Video 1> is the source video for the editing task.\n{frame_defs}\n"
                f"<Subject 1> is {text}, exactly as shown in {pics_txt}. <Subject 1> replaces {who} in <Video 1>.\n\n"
                f"summary:\n[video editing + character replacement] The target video is an edited version of <Video 1> in which "
                f"{who} becomes <Subject 1>, looking exactly as in {pics_txt}. The shots, the camera, the motion, the timing, "
                f"the actions, the place and the other people of <Video 1> are kept.\n\n"
                f"retention_analysis:\n<Video 1> (source video editing): fully_preserved - the shots and cuts, the camera framing and "
                f"movement, the location, the light, the other people and the motion and timing of every action are copied frame for frame.\n"
                f"{refs_ret}\n<Subject 1> (appears in [Shot 1]): fully_preserved - the face, hair, body, clothes and colours of "
                f"<Subject 1> stay identical in every frame.\n\n"
                f"detailed_description:\nThe target video keeps the look, the light and the colours of <Video 1>.\n"
                f"[Shot 1] From 00:00.000 to {end}, <Subject 1> does exactly what {who} does in <Video 1>, with the same "
                f"timing, gestures, expressions and camera. In every frame, from the first to the last, {who} is <Subject 1> "
                f"exactly as in {pics_txt}. Only this one figure changes, and everything else stays as in <Video 1>.\n\n"
                f"overall_soundscape:\nThe soundtrack of <Video 1>, unchanged.\n\nnon_diegetic_music:\nN/A")
    return (f"subject_definitions:\n<Video 1> is the source video for the target video edit.\n{frame_defs}\n"
            f"<Subject 1> is what changes: {text}.\n\n"
            f"summary:\n[video editing] The target video is an edited version of <Video 1> in which {text}, with exactly the "
            f"same framing, camera motion, light and timing as <Video 1>.\n\n"
            f"retention_analysis:\n<Video 1> (source video editing): fully_preserved - everything that the change does not "
            f"touch is copied frame for frame: the framing, the camera move, the people, their motion and the timing.\n"
            f"{refs_ret.replace('the look of <Subject 1>', 'the look of the change')}\n<Subject 1> (appears in [Shot 1]): changed - {text}, in every frame.\n\n"
            f"detailed_description:\nThe target video keeps the style and colours of <Video 1>.\n[Shot 1] From 00:00.000 to {end}, "
            f"the shot plays exactly as in <Video 1>, except that {text}, consistently in every frame, as in {pics_txt}.\n\n"
            f"overall_soundscape:\nThe soundtrack of <Video 1>, unchanged.\n\nnon_diegetic_music:\nN/A")


def _lanczos(image, width, height):
    import comfy.utils
    return comfy.utils.common_upscale(image.movedim(-1, 1), width, height, "lanczos", "disabled").movedim(1, -1)


def _cover(image, width, height):
    h, w = image.shape[1], image.shape[2]
    s = max(width / w, height / h)
    sw, sh = max(width, round(w * s)), max(height, round(h * s))
    left, top = (sw - width) // 2, (sh - height) // 2
    return _lanczos(image, sw, sh)[:, top:top + height, left:left + width]


class AerisRemakeConditioning:
    CATEGORY = "Aeris"
    RETURN_TYPES = ("CONDITIONING", "LATENT", "INT")
    RETURN_NAMES = ("positive", "latent", "frames")
    FUNCTION = "run"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "clip": ("CLIP",), "vae": ("VAE",), "audio_vae": ("VAE",),
            "source": ("IMAGE", {"tooltip": "The source clip's frames at 24 fps: motion, camera, framing and everything not changed."}),
            "mode": (["swap", "edit"], {"tooltip": "swap: replace a character. edit: change the scene (remove, add, restyle)."}),
            "prompt": ("STRING", {"multiline": True, "tooltip": "What the target shows (swap: the new character; edit: what "
                                                                "changes), or a full six-section prompt used verbatim."}),
            "replaced": ("STRING", {"default": "", "tooltip": "swap: who is replaced in the source, e.g. 'the man in the grey hoodie'."}),
            "ref_1": ("IMAGE", {"tooltip": "<Picture 1>: a frame of the source repainted to show the target."}),
            "pins": ("STRING", {"default": "", "tooltip": "Optional: the source frame each picture was painted from, e.g. '12, 190'."}),
            "frames": ("INT", {"default": 0, "min": 0, "max": 345, "tooltip": "Output length (17n+5 frames); 0 = as long as the source, up to 294."}),
            "short_edge": ("INT", {"default": 480, "min": 480, "max": 736, "step": 32, "tooltip": "480 (832x480) or 736 (1280x736)."}),
        }, "optional": {"audio": ("AUDIO",), "ref_2": ("IMAGE",), "ref_3": ("IMAGE",), "ref_4": ("IMAGE",)}}

    def run(self, clip, vae, audio_vae, source, mode, prompt, replaced, ref_1, pins, frames, short_edge,
            audio=None, ref_2=None, ref_3=None, ref_4=None):
        import torch
        import comfy.audio
        import comfy.nested_tensor
        import comfy.utils
        import node_helpers
        nf, se = remake_frames(source.shape[0], frames), short_edge
        refs = [r[:1, ..., :3] for r in (ref_1, ref_2, ref_3, ref_4) if r is not None]
        pins = [int(p) for p in pins.replace(",", " ").split()]
        if (nf - 5) % 17:
            raise ValueError(f"frames must be 17n+5, got {nf}")
        if len(pins) not in (0, len(refs)):
            raise ValueError(f"give one pin per picture or none: {len(pins)} pins, {len(refs)} pictures")
        if not all(0 <= p < nf for p in pins):
            raise ValueError(f"pins must be in [0, {nf})")
        source = source[..., :3]
        h, w = source.shape[1], source.shape[2]
        if min(h, w) != se or h % 32 or w % 32:
            long = se * 16 // 9 // 32 * 32
            w, h = (long, se) if w >= h else (se, long)
            source = comfy.utils.common_upscale(source.movedim(-1, 1), w, h, "bicubic", "center").movedim(1, -1)
        source = source[:nf]
        if source.shape[0] < nf:
            raise ValueError(f"the source has {source.shape[0]} frames at 24 fps, at least 90 are needed (3.75 s)")
        text = remake_prompt(mode, prompt, replaced, len(refs), nf)
        segments = ["<Video 1>: ", *["<%.1f seconds>" % s for s in remake_stamps(nf)],
                    *["<Picture %d>: " % (i + 1) for i in range(len(refs))], text]
        tokens = {"qwen3vl_32b": [[t for s in segments for t in clip.tokenize(s)["qwen3vl_32b"][0]]]}
        positive = clip.encode_from_tokens_scheduled(tokens)
        z = vae.encode(source)
        blocks = [{"kind": "video", "latent_t": z.shape[2], "latent_h": h // 16, "latent_w": w // 16,
                   "ref_audio_t": 0, "latent": z, "audio_latent": None}]
        for r in refs:
            rh, rw = r.shape[1], r.shape[2]
            th = max(32, round(rh * se / min(rh, rw) / 32) * 32)
            tw = max(32, round(rw * se / min(rh, rw) / 32) * 32)
            r = r if (rh, rw) == (th, tw) else _lanczos(r, tw, th)
            blocks.append({"kind": "image", "latent_h": th // 16, "latent_w": tw // 16, "latent": vae.encode(r)})
        keyframes = []
        for i, (r, p) in enumerate(zip(refs, pins)):
            if (r.shape[1], r.shape[2]) != (h, w):
                r = _lanczos(r, w, h) if i == 0 else _cover(r, w, h)
            keyframes.append({"resolved_frame_index": p, "latent": vae.encode(r)})
        values = {"minimax_refs": blocks, "minimax_keyframes": keyframes} if keyframes else {"minimax_refs": blocks}
        positive = node_helpers.conditioning_set_values(positive, values)
        n = round((nf + 1) / REMAKE_FPS * REMAKE_AUDIO_SR)
        wav = torch.zeros(2, n)
        if audio is not None:
            wav, sr = audio["waveform"][0].float(), audio["sample_rate"]
            wav = wav.repeat(2, 1) if wav.shape[0] == 1 else wav[:2]
            wav = wav[:, :round(nf / REMAKE_FPS * sr)]
            wav = comfy.audio.resample(wav, sr, REMAKE_AUDIO_SR) if sr != REMAKE_AUDIO_SR else wav
        wav = torch.nn.functional.pad(wav, (0, max(0, n - wav.shape[1])))[:, :n]
        wav = torch.nn.functional.pad(wav, (0, -n % 800))   # whole 800-sample latent frames, no centre crop
        za = audio_vae.encode(wav[None].movedim(1, -1))[..., :round(nf / REMAKE_FPS * REMAKE_AUDIO_LATENT_FPS)]
        video = torch.zeros(1, 24, (nf - 5) // 17 * 5 + 2, h // 16, w // 16)
        latent = {"samples": comfy.nested_tensor.NestedTensor((video, za)),
                  "noise_mask": comfy.nested_tensor.NestedTensor((torch.ones_like(video), torch.zeros_like(za)))}
        return (positive, latent, nf)


class AerisRemakeKeyframeUntil:
    CATEGORY = "Aeris"
    RETURN_TYPES = ("MODEL",)
    FUNCTION = "run"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"model": ("MODEL",), "keyframe_until": ("FLOAT", {"default": 0.9, "min": 0.0, "max": 1.0, "step": 0.01}),
                             "memory_factor": ("FLOAT", {"default": 2.5, "min": 1.0, "max": 8.0, "step": 0.1,
                                                         "tooltip": "Scales ComfyUI's memory estimate while it loads the model: a bypass "
                                                                    "LoRA and the source video's reference tokens are not counted, so "
                                                                    "without it the text encoder stays on the GPU and sampling runs out of memory."})}}

    def run(self, model, keyframe_until, memory_factor=1.0):
        import comfy.patcher_extension

        def release(executor, x, timestep, context, transformer_options, minimax_payload=None, **kwargs):
            p = minimax_payload or {}
            if p.get("keyframes") and float(timestep.flatten()[0]) / 1000 < keyframe_until:
                refs = p.get("refs") or []
                minimax_payload = dict(p, keyframes=None, layout=None,
                                       cond_video_latents=[r["latent"] for r in refs if "latent" in r],
                                       cond_audio_latents=[r["audio_latent"] for r in refs if r.get("audio_latent") is not None])
            return executor(x, timestep, context, transformer_options, minimax_payload=minimax_payload, **kwargs)

        def prepare(executor, model, *args, **kwargs):   # the factor applies only while the model is being loaded
            base = model.model
            old = base.memory_usage_factor
            base.memory_usage_factor = old * memory_factor
            try:
                return executor(model, *args, **kwargs)
            finally:
                base.memory_usage_factor = old

        m = model.clone()
        m.add_wrapper_with_key(comfy.patcher_extension.WrappersMP.DIFFUSION_MODEL, "aeris_remake_keyframe_until", release)
        if memory_factor != 1.0:
            m.add_wrapper_with_key(comfy.patcher_extension.WrappersMP.PREPARE_SAMPLING, "aeris_remake_memory", prepare)
        return (m,)


class _RemakeNoiseSource:
    def __init__(self, seed, skip):
        self.seed, self.skip = seed, skip

    def generate_noise(self, input_latent):
        import torch
        import comfy.nested_tensor
        g = torch.Generator().manual_seed(self.seed)
        for shape in self.skip:
            torch.randn(shape, generator=g)
        return comfy.nested_tensor.NestedTensor([torch.randn(t.shape, generator=g) for t in input_latent["samples"].unbind()])


class AerisRemakeNoise:
    CATEGORY = "Aeris"
    RETURN_TYPES = ("NOISE",)
    FUNCTION = "run"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"positive": ("CONDITIONING",),
                             "seed": ("INT", {"default": 0, "min": 0, "max": 0xffffffffffffffff, "control_after_generate": True})}}

    def run(self, positive, seed):
        c = positive[0][1]
        skip = [b["latent"].shape for b in c.get("minimax_refs", []) + c.get("minimax_keyframes", []) if "latent" in b]
        return (_RemakeNoiseSource(seed, skip),)


# ---------------------------------------------------------------- Kandinsky ImageSR 2.0 (×2 / ×4 picture upscale)
# Port of kandinskylab/kandinsky-image-sr (MIT, Copyright (c) Kandinsky Lab): one flow step of a Kandinsky 5 DiT whose
# zero-text conditioning is baked into per-timestep tables, on 1024 px output tiles blended with boundary-aware Hanning
# windows. Same maths as the official pipeline; weights are the official Diffusers shards, loaded without accelerate.
KSR_DIR = "kandinsky_imagesr_2.0"   # under diffusion_models/: the 3 transformer shards + vae.safetensors (FLUX.1 VAE)
KSR_TRANSFORMER = dict(in_visual_dim=16, out_visual_dim=16, time_dim=512, patch_size=(1, 2, 2), model_dim=2560,
                       ff_dim=10240, num_visual_blocks=50, axes_dims=(32, 48, 48), baked_latent_size=128,
                       baked_timesteps=(0.07, 0.086, 0.1, 0.118, 0.134, 0.15, 0.17, 0.18, 0.1885, 0.207, 0.21, 0.2255,
                                        0.244, 0.27, 0.278, 0.3, 0.312, 0.346, 0.38))
KSR_VAE = dict(in_channels=3, out_channels=3, latent_channels=16, block_out_channels=(128, 256, 512, 512),
               down_block_types=("DownEncoderBlock2D",) * 4, up_block_types=("UpDecoderBlock2D",) * 4,
               layers_per_block=2, norm_num_groups=32, act_fn="silu", sample_size=1024, scaling_factor=0.3611,
               shift_factor=0.1159, force_upcast=True, mid_block_add_attention=True, use_quant_conv=False,
               use_post_quant_conv=False)
KSR_CREATIVITY = {2: (0.07, 0.086, 0.118, 0.134, 0.15, 0.18, 0.21, 0.27, 0.30),   # level 4 = the release default
                  4: (0.17, 0.1885, 0.207, 0.2255, 0.244, 0.278, 0.312, 0.346, 0.38)}
KSR_TILE, KSR_OVERLAP, KSR_MAX_SIDE = 1024, 0.25, 16384   # a bigger result: the input is shrunk to fit


def ksr_tile_positions(length: int, tile: int, stride: int) -> list:
    if length <= tile:
        return [0]
    positions = list(range(0, length - tile, stride))
    if positions[-1] + tile < length:
        positions.append(length - tile)
    return positions


def ksr_plan(height: int, width: int, factor: int) -> tuple:
    """Input tile side, row tops and column lefts (on the input padded to at least one tile), output size."""
    lq = KSR_TILE // factor
    stride = max(1, int(lq * (1.0 - KSR_OVERLAP)))
    tops = ksr_tile_positions(max(height, lq), lq, stride)
    lefts = ksr_tile_positions(max(width, lq), lq, stride)
    return lq, tops, lefts, (height * factor, width * factor)


def _ksr_window(size, top, bottom, left, right, device):
    import math
    import torch
    w = 0.5 - 0.5 * torch.cos(2 * math.pi * torch.arange(size, device=device) / size)
    wy, wx = w.clone(), w.clone()
    half = size // 2
    if top:
        wy[:half] = 1.0
    if bottom:
        wy[half:] = 1.0
    if left:
        wx[:half] = 1.0
    if right:
        wx[half:] = 1.0
    return wy[:, None] * wx[None, :]


_KSR = {}


def _ksr_model_class():
    """The baked transformer (official KandinskyImageSRBakedTransformer3DModel), built on Diffusers' Kandinsky 5 parts."""
    if "cls" in _KSR:
        return _KSR["cls"]
    import torch
    import torch.nn as nn
    from diffusers.models.transformers.transformer_kandinsky import (
        Kandinsky5Attention, Kandinsky5FeedForward, Kandinsky5Modulation, Kandinsky5OutLayer, Kandinsky5RoPE3D,
        Kandinsky5VisualEmbeddings, fractal_flatten, fractal_unflatten)

    class Block(nn.Module):
        def __init__(self, model_dim, time_dim, ff_dim, head_dim, num_timesteps):
            super().__init__()
            self.visual_modulation = Kandinsky5Modulation(time_dim, model_dim, 9)
            self.self_attention_norm = nn.LayerNorm(model_dim, elementwise_affine=False)
            self.self_attention = Kandinsky5Attention(model_dim, head_dim)
            self.feed_forward_norm = nn.LayerNorm(model_dim, elementwise_affine=False)
            self.feed_forward = Kandinsky5FeedForward(model_dim, ff_dim)
            self.register_buffer("xattn_bias_table", torch.zeros(num_timesteps, model_dim))

        def forward(self, x, time_embed, rope, ti):
            sa, _, ff = torch.chunk(self.visual_modulation(time_embed).unsqueeze(dim=1), 3, dim=-1)
            shift, scale, gate = torch.chunk(sa, 3, dim=-1)
            out = (self.self_attention_norm(x.float()) * (scale.float() + 1.0) + shift.float()).type_as(x)
            out = self.self_attention(out, rotary_emb=rope, sparse_params=None)
            x = (x.float() + gate.float() * out.float()).type_as(x)
            x = (x.float() + self.xattn_bias_table.index_select(0, ti).unsqueeze(1)).type_as(x)
            shift, scale, gate = torch.chunk(ff, 3, dim=-1)
            out = (self.feed_forward_norm(x.float()) * (scale.float() + 1.0) + shift.float()).type_as(x)
            out = self.feed_forward(out)
            return (x.float() + gate.float() * out.float()).type_as(x)

    class KandinskySR(nn.Module):
        def __init__(self, in_visual_dim, out_visual_dim, time_dim, patch_size, model_dim, ff_dim, num_visual_blocks,
                     axes_dims, baked_timesteps, baked_latent_size):
            super().__init__()
            self.patch_size, self.baked_timesteps, self.latent = patch_size, tuple(baked_timesteps), baked_latent_size
            self.visual_embeddings = Kandinsky5VisualEmbeddings(in_visual_dim, model_dim, patch_size)
            self.visual_rope_embeddings = Kandinsky5RoPE3D(axes_dims)
            self.visual_transformer_blocks = nn.ModuleList(
                [Block(model_dim, time_dim, ff_dim, sum(axes_dims), len(baked_timesteps)) for _ in range(num_visual_blocks)])
            self.out_layer = Kandinsky5OutLayer(model_dim, time_dim, out_visual_dim, patch_size)
            self.register_buffer("time_embed_table", torch.zeros(len(baked_timesteps), time_dim))

        def forward(self, latent, t):   # latent (B, 1, 128, 128, 16), t: one baked timestep in (0, 1)
            index = min(range(len(self.baked_timesteps)), key=lambda i: abs(self.baked_timesteps[i] - t))
            if abs(self.baked_timesteps[index] - t) > 1e-6:
                raise ValueError(f"timestep {t} is not baked in Kandinsky ImageSR")
            ti = torch.full((latent.shape[0],), index, device=latent.device, dtype=torch.long)
            time_embed = self.time_embed_table.index_select(0, ti)
            x = self.visual_embeddings(latent)
            shape = x.shape[:-1]
            pt, ph, pw = self.patch_size
            d = latent.device
            pos = (torch.arange(1 // pt, device=d), torch.arange(self.latent // ph, device=d), torch.arange(self.latent // pw, device=d))
            rope = self.visual_rope_embeddings(shape, pos, (1.0, 1.0, 1.0))
            x, rope = fractal_flatten(x, rope, shape, block_mask=False)
            for block in self.visual_transformer_blocks:
                x = block(x, time_embed, rope, ti)
            x = fractal_unflatten(x, shape, block_mask=False)
            return self.out_layer(x, None, time_embed)

    _KSR["cls"] = KandinskySR
    return KandinskySR


def _ksr_load():
    """Transformer + VAE kept in RAM between runs (moved to the GPU only while upscaling, so ComfyUI's own memory
    accounting stays right). Tensors keep their stored dtypes: bf16, with the modulation and baked tables in fp32."""
    if "model" in _KSR:
        return _KSR["model"], _KSR["vae"]
    import os
    import torch
    import folder_paths
    from diffusers import AutoencoderKL
    from safetensors.torch import load_file
    root = next((os.path.join(p, KSR_DIR) for p in folder_paths.get_folder_paths("diffusion_models")
                 if os.path.isdir(os.path.join(p, KSR_DIR))), None)
    if root is None:
        raise FileNotFoundError(f"Kandinsky ImageSR 2.0 weights not found (diffusion_models/{KSR_DIR}/)")
    shards = sorted(f for f in os.listdir(root) if f.startswith("diffusion_pytorch_model-") and f.endswith(".safetensors"))
    with torch.device("meta"):   # no 10 GB of throw-away init: the weights are assigned below
        model = _ksr_model_class()(**KSR_TRANSFORMER)
        vae = AutoencoderKL(**KSR_VAE)
    # the RoPE tables are computed in __init__ and not saved: build that module for real
    model.visual_rope_embeddings = type(model.visual_rope_embeddings)(KSR_TRANSFORMER["axes_dims"])
    sd = {}
    for f in shards:
        sd.update(load_file(os.path.join(root, f)))
    model.load_state_dict(sd, strict=True, assign=True)
    vae.load_state_dict(load_file(os.path.join(root, "vae.safetensors")), strict=True, assign=True)
    del sd
    left = [n for m in (model, vae) for n, t in [*m.named_parameters(), *m.named_buffers()] if t.is_meta]
    if left:
        raise RuntimeError(f"Kandinsky ImageSR: tensors not loaded: {left[:5]}")
    model.eval().requires_grad_(False)
    vae.eval().requires_grad_(False)
    _KSR["model"], _KSR["vae"] = model, vae
    log.info("aeris: Kandinsky ImageSR 2.0 loaded from %s", root)
    return model, vae


def ksr_upscale(model, vae, image, factor: int, t: float, device, on_tile=None):
    """image (1, 3, H, W) in [0, 1] on the CPU -> (1, 3, H*factor, W*factor) on the CPU."""
    import torch
    import torch.nn.functional as F
    _, _, h, w = image.shape
    lq, tops, lefts, (out_h, out_w) = ksr_plan(h, w, factor)
    padded = F.pad(image, (0, max(0, lq - w), 0, max(0, lq - h)), mode="replicate") if h < lq or w < lq else image
    ph, pw = padded.shape[-2] * factor, padded.shape[-1] * factor
    acc = torch.zeros(1, 3, ph, pw, device=device)
    weights = torch.zeros(1, 1, ph, pw, device=device)
    model_dtype = model.visual_embeddings.in_layer.weight.dtype
    vae_dtype = next(vae.parameters()).dtype
    sf = float(KSR_VAE["scaling_factor"])
    auto = device.type == "cuda"
    for r, top in enumerate(tops):
        for c, left in enumerate(lefts):
            tile = padded[:, :, top:top + lq, left:left + lq].to(device)
            tile = F.interpolate(tile, size=(KSR_TILE, KSR_TILE), mode="bicubic", align_corners=False).clamp(0.0, 1.0)
            lat = vae.encode((tile * 2.0 - 1.0).to(vae_dtype)).latent_dist.mode().float() * sf
            x = lat.permute(0, 2, 3, 1).unsqueeze(1)
            with torch.autocast(device_type="cuda", dtype=model_dtype, enabled=auto and model_dtype != torch.float32):
                pred = model(x.to(model_dtype), t)
            lat = lat - t * pred.squeeze(1).permute(0, 3, 1, 2).float()
            with torch.autocast(device_type="cuda", dtype=vae_dtype, enabled=auto and vae_dtype != torch.float32):
                dec = vae.decode((lat / sf).to(vae_dtype)).sample
            dec = (dec.float().clamp(-1.0, 1.0) + 1.0) * 0.5
            win = _ksr_window(KSR_TILE, r == 0, r == len(tops) - 1, c == 0, c == len(lefts) - 1, device)[None, None]
            y, x0 = top * factor, left * factor
            acc[:, :, y:y + KSR_TILE, x0:x0 + KSR_TILE] += dec * win
            weights[:, :, y:y + KSR_TILE, x0:x0 + KSR_TILE] += win
            if on_tile:
                on_tile()
    return (acc / weights.clamp_min(1e-6))[:, :, :out_h, :out_w].cpu()


def ksr_fit(image, factor: int):
    """The picture as given, or shrunk (antialiased bicubic) so that ×factor stays within KSR_MAX_SIDE per side."""
    _, h, w, _ = image.shape
    scale = KSR_MAX_SIDE / (max(h, w) * factor)
    if scale >= 1:
        return image
    import torch.nn.functional as F
    nh, nw = max(1, int(h * scale)), max(1, int(w * scale))
    log.info("aeris: Kandinsky SR: %dx%d x%d would pass %d px, the input is shrunk to %dx%d", w, h, factor, KSR_MAX_SIDE, nw, nh)
    x = F.interpolate(image[..., :3].permute(0, 3, 1, 2).float(), size=(nh, nw), mode="bicubic", antialias=True, align_corners=False)
    return x.clamp(0.0, 1.0).permute(0, 2, 3, 1)


class AerisKandinskySR:
    """Kandinsky ImageSR 2.0: ×2 or ×4 in one diffusion step, faithful to the picture (creativity 4 = the release
    default; lower keeps closer to the source, higher invents more fine detail)."""
    CATEGORY = "Aeris"
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "upscale"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                             "factor": ("INT", {"default": 2, "min": 1, "max": 4, "step": 1}),
                             "creativity": ("INT", {"default": 4, "min": 0, "max": 8})}}

    def upscale(self, image, factor, creativity):
        import torch
        import comfy.model_management as mm
        import comfy.utils
        if int(factor) < 2:  # ×1: an optional upscale left off (e.g. after a watermark removal) costs nothing
            return (image,)
        factor = 4 if int(factor) >= 3 else 2
        t = KSR_CREATIVITY[factor][max(0, min(8, int(creativity)))]
        image = ksr_fit(image, factor)
        _, h, w, _ = image.shape
        model, vae = _ksr_load()
        device = mm.get_torch_device()
        size = sum(p.numel() * p.element_size() for p in model.parameters()) + sum(b.numel() * b.element_size() for b in model.buffers())
        size += sum(p.numel() * p.element_size() for p in vae.parameters())
        mm.free_memory(size + (3 << 30), device)
        _, tops, lefts, _ = ksr_plan(h, w, factor)
        bar = comfy.utils.ProgressBar(len(tops) * len(lefts) * image.shape[0])

        def tick():
            mm.throw_exception_if_processing_interrupted()
            bar.update(1)
        out = []
        try:
            model.to(device)
            vae.to(device)
            with torch.inference_mode():
                for i in range(image.shape[0]):
                    src = image[i:i + 1, :, :, :3].permute(0, 3, 1, 2).float().cpu()
                    out.append(ksr_upscale(model, vae, src, factor, t, device, tick).permute(0, 2, 3, 1))
        finally:
            model.to("cpu")
            vae.to("cpu")
            mm.soft_empty_cache()
        return (torch.cat(out).clamp(0.0, 1.0),)


# ---------------------------------------------------------------- MiniMax H3: INT8 attention by default
def h3_int8_attention():
    """Comfy Kitchen's INT8 attention (what ModelAttentionBackend's « comfy kitchen attention » sets) for every H3 run that
    does not pick a backend itself: on the RTX 5090 Mobile it halves H3's sampling time (R2V 480p 5 s: 22 → 11 min, 66 →
    31 s per step) with no visible change at the same seed. A workflow's own ModelAttentionBackend still wins."""
    try:
        import comfy.ldm.minimax.model as h3
        from comfy.ldm.modules.attention import get_attention_function
    except ImportError:   # outside ComfyUI (tests, catalog build) or an engine without H3
        return False
    kitchen = get_attention_function("comfy_kitchen_int8", None)
    if kitchen is None or getattr(h3.optimized_attention, "aeris_int8", False):
        return False
    original = h3.optimized_attention

    def override(_, *args, **kwargs):
        return kitchen(*args, **kwargs)
    if getattr(kitchen, "container_function", None) is not None:
        override.container_function = kitchen.container_function

    def attention(*args, transformer_options=None, **kwargs):
        options = transformer_options if transformer_options is not None else {}
        if "optimized_attention_override" not in options:
            options = {**options, "optimized_attention_override": override}
        return original(*args, transformer_options=options, **kwargs)
    attention.aeris_int8 = True
    h3.optimized_attention = attention
    log.info("aeris: MiniMax H3 uses Comfy Kitchen INT8 attention by default")
    return True


def _resize(img, h, w):
    """img: B, H, W, C tensor in 0..1 -> B, h, w, C (antialiased when shrinking)."""
    import torch.nn.functional as F
    x = img.movedim(-1, 1)
    small = h * w < x.shape[2] * x.shape[3]
    x = F.interpolate(x, size=(h, w), mode="bilinear" if small else "bicubic", antialias=small, align_corners=False)
    return x.movedim(1, -1).clamp(0, 1)


ZONE_WEAK, ZONE_STRONG, ZONE_GROW, ZONE_SHARE = 3.5, 6.0, 90, 0.4   # brightness-shift zones: z-scores, dilation (short side /), share of the top peak


def changed_mask(orig, edit, sensitivity=1.0, limit=None):
    """orig, edit: H, W, 3 float arrays in 0..1, same size; limit: optional H, W bool array, the only area where a
    change may be kept. Returns (soft mask H, W in 0..1, per-channel tone offset, bool H, W of the confirmed marks
    only: the brightness-shift zones, without the faint changes taken on smooth areas)."""
    import numpy as np
    from scipy import ndimage as ndi
    H, W, _ = orig.shape
    s = min(H, W)
    off = np.median(orig - edit, axis=(0, 1))  # edit models shift the tones a little everywhere
    e = edit + off
    sig = max(1.0, s / 700)
    a = ndi.gaussian_filter(orig, (sig, sig, 0))
    b = ndi.gaussian_filter(e, (sig, sig, 0))
    # changed only if the original falls outside the edit's local range: the edit drifts a pixel or two, which would
    # otherwise light up every edge of the picture
    k = 2 * int(round(2 * sig)) + 1
    lo = ndi.minimum_filter(b, size=(k, k, 1))
    hi = ndi.maximum_filter(b, size=(k, k, 1))
    diff = np.maximum(lo - a, a - hi).clip(0).max(-1)
    med = np.median(diff)
    mad = np.median(np.abs(diff - med)) + 1e-6
    t = max(0.03, med + 8 * mad) / sensitivity
    # on smooth areas (sky, walls) the edit re-draws nothing, so a faint mark is caught with a much lower threshold
    # (texture measured on the edit: on the original, a mark's own edges would make a plain sky look busy)
    tex = ndi.gaussian_filter(np.abs(e - ndi.gaussian_filter(e, (2 * sig, 2 * sig, 0))).max(-1), 4 * sig)
    low = np.maximum(0.012, 2.5 * tex) / sensitivity
    smooth = ndi.binary_opening((tex < 0.012) & (diff > low), iterations=1)
    m = ndi.binary_opening(diff > t, iterations=1) | smooth
    # a lower threshold next to what was found: the faint parts of a mark over busy texture
    near = ndi.binary_dilation(m, iterations=max(3, int(s * 0.02)))
    m = m | (near & ndi.binary_opening(diff > t * 0.4, iterations=1))
    # where the mark is: a mark shifts the brightness of its whole area one way (lighter for a white logo, darker for a
    # black stamp), while texture the edit re-draws averages out at a slightly larger scale. Only those zones are kept.
    # One watermark has one colour, so its zones all shift the same way, and they are the strongest ones: a zone is kept
    # when it shifts like the strongest zone and reaches ZONE_SHARE of its peak (a wall the edit happened to re-light
    # stays below).
    shift = ndi.gaussian_filter((orig - e).mean(-1), max(2.0, s / 120))
    z = (shift - np.median(shift)) / (1.4826 * np.median(np.abs(shift - np.median(shift))) + 1e-4)
    zl, zn = ndi.label(np.abs(z) > ZONE_WEAK * sensitivity ** -0.5)
    zone = np.zeros_like(m)
    if zn:
        idx = range(1, zn + 1)
        hi_, lo_ = np.asarray(ndi.maximum(z, zl, idx)), np.asarray(ndi.minimum(z, zl, idx))
        peak = np.where(hi_ >= -lo_, hi_, lo_)       # signed peak of each zone
        top = peak[np.argmax(np.abs(peak))]
        keep = (np.sign(peak) == np.sign(top)) & (np.abs(peak) > max(ZONE_STRONG / sensitivity, ZONE_SHARE * abs(top)))
        zone = np.isin(zl, 1 + np.flatnonzero(keep))
    # (smooth areas skip this filter: nothing is re-drawn there, and a faint mark on a pale sky barely shifts it)
    marks = m & ndi.binary_dilation(zone, iterations=max(2, int(s / ZONE_GROW)))
    m = marks | smooth
    if limit is not None:
        m &= limit
        marks &= limit
    lab, n = ndi.label(m)
    if n:
        area = ndi.sum(m, lab, range(1, n + 1))
        m = np.isin(lab, 1 + np.flatnonzero(area >= s * s * 2e-5))
    r = max(2, int(s * 0.006))
    m = ndi.binary_closing(m, iterations=r)
    m = ndi.binary_fill_holes(ndi.binary_dilation(m, iterations=r))
    soft = np.clip(ndi.gaussian_filter(m.astype(np.float32), max(1.0, r / 2)) * 1.5, 0, 1)
    return soft, off, marks


def _pad_box(x0, y0, x1, y1, H, W):
    """A mark's box grown with room for the edit model to see the context (at least 768 px a side), kept inside."""
    pad = max(0.3 * max(x1 - x0, y1 - y0), 0.06 * min(H, W))
    x0, x1, y0, y1 = x0 - pad, x1 + pad, y0 - pad, y1 + pad
    side = min(768, H, W)  # an edit model needs some picture around a small mark
    if x1 - x0 < side:
        c = (x0 + x1) / 2; x0, x1 = c - side / 2, c + side / 2
    if y1 - y0 < side:
        c = (y0 + y1) / 2; y0, y1 = c - side / 2, c + side / 2
    if x0 < 0: x1, x0 = min(W, x1 - x0), 0
    if x1 > W: x0, x1 = max(0, x0 - (x1 - W)), W
    if y0 < 0: y1, y0 = min(H, y1 - y0), 0
    if y1 > H: y0, y1 = max(0, y0 - (y1 - H)), H
    return int(x0), int(y0), int(round(x1)), int(round(y1))


def zones(mask, H, W, megapixels, most=2):
    """Groups of marks in an H x W picture (mask: h, w bool array at any size), largest first: [(x, y, w, h, worth)].
    Marks whose padded boxes overlap form one group; groups are merged down to `most`. `worth`: editing that box alone
    gains resolution over editing the whole picture at `megapixels` (the edit model's working size)."""
    import numpy as np
    from scipy import ndimage as ndi
    sy, sx = H / mask.shape[0], W / mask.shape[1]
    lab, n = ndi.label(mask)
    boxes = []
    for sl in ndi.find_objects(lab) if n else []:
        boxes.append(list(_pad_box(sl[1].start * sx, sl[0].start * sy, sl[1].stop * sx, sl[0].stop * sy, H, W)))
    def overlap(p, q):
        return p[0] < q[2] and q[0] < p[2] and p[1] < q[3] and q[1] < p[3]
    def union(p, q):
        return [min(p[0], q[0]), min(p[1], q[1]), max(p[2], q[2]), max(p[3], q[3])]
    merged = True
    while merged:
        merged = False
        for i in range(len(boxes)):
            for j in range(i + 1, len(boxes)):
                if overlap(boxes[i], boxes[j]):
                    boxes[i] = union(boxes[i], boxes.pop(j)); merged = True; break
            if merged:
                break
    area = lambda q: (q[2] - q[0]) * (q[3] - q[1])
    while len(boxes) > most:  # merge the pair whose union grows least
        i, j = min(((i, j) for i in range(len(boxes)) for j in range(i + 1, len(boxes))),
                   key=lambda t: area(union(boxes[t[0]], boxes[t[1]])) - area(boxes[t[0]]) - area(boxes[t[1]]))
        boxes[i] = union(boxes[i], boxes.pop(j))
    whole = min(1.0, (megapixels * 1e6 / (H * W)) ** 0.5)
    out = []
    for x0, y0, x1, y1 in sorted(boxes, key=area, reverse=True):
        zone = min(1.0, (megapixels * 1e6 / ((x1 - x0) * (y1 - y0))) ** 0.5)
        out.append((x0, y0, x1 - x0, y1 - y0, zone >= 1.25 * whole))
    return out


def _to_np(img):
    return img[0, :, :, :3].float().cpu().numpy()


def patch_back(o, e, sensitivity=1.0, limit=None, mask=None):
    """o: 1, H, W, 3 original; e: 1, h, w, 3 edit (any size). Returns (image 1, H, W, 3, mask 1, H, W, marks 1, H, W
    (the confirmed marks, where a second edit at full resolution pays off)). The change is
    found at the edit's size (both pictures equally sharp), then scaled up. `mask` (any size) replaces the detection."""
    import numpy as np
    import torch
    H, W = o.shape[1], o.shape[2]
    h, w = e.shape[1], e.shape[2]
    small = _resize(o, h, w) if (h, w) != (H, W) else o
    if mask is not None:
        m = _resize(mask.reshape(1, mask.shape[-2], mask.shape[-1], 1).float().to(o), h, w)[0, :, :, 0].cpu().numpy()
        keep = m < 0.5
        diff = _to_np(small) - _to_np(e)
        off = np.median(diff[keep], axis=0) if keep.any() else np.zeros(3, np.float32)
        soft = m
        marks = m > 0.5
    else:
        lim = None
        if limit is not None:
            lim = _resize(limit.reshape(1, limit.shape[-2], limit.shape[-1], 1).float().to(o), h, w)[0, :, :, 0].cpu().numpy() > 0.5
        soft, off, marks = changed_mask(_to_np(small), _to_np(e), sensitivity, lim)
    m = torch.from_numpy(np.ascontiguousarray(soft, np.float32))[None, :, :, None].to(o)
    k = torch.from_numpy(np.ascontiguousarray(marks, np.float32))[None, :, :, None].to(o)
    if (h, w) != (H, W):
        m = _resize(m, H, W)
        k = _resize(k, H, W)
        e = _resize(e, H, W)
    e = (e + torch.from_numpy(np.asarray(off, np.float32)).to(o)).clamp(0, 1)
    return o * (1 - m) + e * m, m[..., 0], (k[..., 0] > 0.5).to(o.dtype)


class AerisFitPixels:
    CATEGORY = "aeris"
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                             "megapixels": ("FLOAT", {"default": 1.6, "min": 0.25, "max": 16.0, "step": 0.05})}}

    def run(self, image, megapixels):
        h, w = image.shape[1], image.shape[2]
        scale = (megapixels * 1e6 / (h * w)) ** 0.5
        if scale >= 1:
            return (image,)
        return (_resize(image, max(32, round(h * scale)), max(32, round(w * scale))),)


class AerisPatchBack:
    CATEGORY = "aeris"
    RETURN_TYPES = ("IMAGE", "MASK", "MASK")
    RETURN_NAMES = ("image", "mask", "marks")
    FUNCTION = "run"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"original": ("IMAGE",), "edited": ("IMAGE",),
                             "sensitivity": ("FLOAT", {"default": 1.0, "min": 0.25, "max": 4.0, "step": 0.05})},
                "optional": {"mask": ("MASK",)}}

    def run(self, original, edited, sensitivity, mask=None):
        o = original[:1, :, :, :3].float()
        out, m, marks = patch_back(o, edited[:1, :, :, :3].float().to(o.device), sensitivity, mask=mask)
        log.info("aeris: patch back %dx%d, %.1f %% of the picture taken from the edit", o.shape[2], o.shape[1],
                 100 * float((m > 0.5).float().mean()))
        return (out, m, marks)


class AerisZoneCrop:
    """Where a first, whole-picture edit changed something (its mask), crop the original at full resolution around one
    group of marks (`index`, largest first), so a second edit of that zone alone sees more pixels. `refine` is false
    when there is no such group or it is not worth it (the crop would be shrunk about as much as the whole picture)."""
    CATEGORY = "aeris"
    RETURN_TYPES = ("IMAGE", "MASK", "INT", "INT", "BOOLEAN")
    RETURN_NAMES = ("crop", "limit", "x", "y", "refine")
    FUNCTION = "run"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"original": ("IMAGE",), "mask": ("MASK",),
                             "megapixels": ("FLOAT", {"default": 1.6, "min": 0.25, "max": 16.0, "step": 0.05}),
                             "index": ("INT", {"default": 0, "min": 0, "max": 1})},
                "optional": {"force": ("BOOLEAN", {"default": False})}}

    def run(self, original, mask, megapixels, index, force=False):
        import numpy as np
        import torch
        from scipy import ndimage as ndi
        H, W = original.shape[1], original.shape[2]
        m = mask.reshape(-1, mask.shape[-2], mask.shape[-1])[0].float().cpu().numpy() > 0.5
        found = zones(m, H, W, megapixels)
        if index >= len(found):
            return (original[:1, :64, :64, :3], torch.zeros(1, 64, 64), 0, 0, False)
        x, y, w, h, refine = found[index]
        refine = refine or force   # a zone painted by hand is always edited on its own
        crop = original[:1, y:y + h, x:x + w, :3]
        # the second edit may only change what the first one found, grown a little (its edges, a faint tail)
        big = _resize(torch.from_numpy(m.astype(np.float32))[None, :, :, None], H, W)[0, y:y + h, x:x + w, 0].numpy() > 0.5
        grow = max(4, int(min(h, w) * 0.03))
        limit = torch.from_numpy(ndi.binary_dilation(big, iterations=grow).astype(np.float32))[None]
        log.info("aeris: zone %d: %dx%d at (%d, %d) of %dx%d, refine=%s", index, w, h, x, y, W, H, refine)
        return (crop, limit, x, y, bool(refine))


class AerisZonePaste:
    """Second edit of one zone: keep it only where it removed something (inside `limit`), and blend that into `base`
    (the result so far) at the zone's place. Everywhere else `base` is kept; the mask grows by what was taken."""
    CATEGORY = "aeris"
    RETURN_TYPES = ("IMAGE", "MASK")
    RETURN_NAMES = ("image", "mask")
    FUNCTION = "run"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"base": ("IMAGE",), "base_mask": ("MASK",), "crop": ("IMAGE",), "edited": ("IMAGE",),
                             "limit": ("MASK",),
                             "x": ("INT", {"default": 0, "min": 0, "max": 1 << 16}),
                             "y": ("INT", {"default": 0, "min": 0, "max": 1 << 16}),
                             "sensitivity": ("FLOAT", {"default": 1.0, "min": 0.25, "max": 4.0, "step": 0.05})},
                "optional": {"mask": ("MASK",)}}

    def run(self, base, base_mask, crop, edited, limit, x, y, sensitivity, mask=None):
        out = base[:1, :, :, :3].float().clone()
        c = crop[:1, :, :, :3].float().to(out.device)
        h, w = c.shape[1], c.shape[2]
        given = None
        if mask is not None:   # a zone painted by hand: take the edit exactly there (softened edge), no detection
            import torch
            from scipy import ndimage as ndi
            mm = mask.reshape(-1, mask.shape[-2], mask.shape[-1])[:1].float()
            if mm.shape[-2:] != out.shape[1:3]:
                mm = _resize(mm[..., None], out.shape[1], out.shape[2])[..., 0]
            g = mm[0, y:y + h, x:x + w].cpu().numpy() > 0.5
            g = ndi.gaussian_filter(ndi.binary_dilation(g, iterations=max(2, int(min(h, w) * 0.006))).astype("float32"), max(1.0, min(h, w) * 0.004))
            given = torch.from_numpy(g)[None]
        zone, zm, _ = patch_back(c, edited[:1, :, :, :3].float().to(out.device), sensitivity, limit=limit, mask=given)
        a = zm[..., None]
        out[:, y:y + h, x:x + w] = out[:, y:y + h, x:x + w] * (1 - a) + zone * a
        m = base_mask.reshape(1, base_mask.shape[-2], base_mask.shape[-1]).float().to(out.device).clone()
        m[:, y:y + h, x:x + w] = m[:, y:y + h, x:x + w].maximum(zm)
        log.info("aeris: zone pasted at (%d, %d), %.2f %% of the picture changed", x, y, 100 * float((m > 0.5).float().mean()))
        return (out, m)


class AerisSaveMask:
    """Writes the mask next to the result (output folder) under the result's prefix, reported in the history under
    "aeris_masks" (not "images": it is not a render), for the viewer to show and edit it."""
    CATEGORY = "aeris"
    RETURN_TYPES = ()
    FUNCTION = "run"
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"mask": ("MASK",), "filename_prefix": ("STRING", {"default": "aeris/mask"})}}

    def run(self, mask, filename_prefix):
        import numpy as np
        import folder_paths
        from PIL import Image
        m = mask.reshape(-1, mask.shape[-2], mask.shape[-1])[0].float().clamp(0, 1).cpu().numpy()
        out_dir = folder_paths.get_output_directory()
        full, name, counter, sub, _ = folder_paths.get_save_image_path(filename_prefix, out_dir, m.shape[1], m.shape[0])
        fname = f"{name}_{counter:05}_.png"
        Image.fromarray((m * 255).round().astype(np.uint8), "L").save(os.path.join(full, fname), optimize=True)
        return {"ui": {"aeris_masks": [{"filename": fname, "subfolder": sub, "type": "output"}]}}


h3_int8_attention()

comfy.lora.model_lora_keys_unet = model_lora_keys_unet
NODE_CLASS_MAPPINGS = {"AerisTrimBorder": AerisTrimBorder, "AerisH3Carry": AerisH3Carry,
                       "AerisH3TrimStart": AerisH3TrimStart, "AerisRemakeConditioning": AerisRemakeConditioning,
                       "AerisRemakeKeyframeUntil": AerisRemakeKeyframeUntil, "AerisRemakeNoise": AerisRemakeNoise,
                       "AerisKandinskySR": AerisKandinskySR, "AerisFitPixels": AerisFitPixels,
                       "AerisPatchBack": AerisPatchBack, "AerisZoneCrop": AerisZoneCrop, "AerisZonePaste": AerisZonePaste,
                       "AerisSaveMask": AerisSaveMask}
NODE_DISPLAY_NAME_MAPPINGS = {"AerisTrimBorder": "Aeris Trim Border", "AerisH3Carry": "Aeris H3 Carry",
                              "AerisH3TrimStart": "Aeris H3 Trim Start", "AerisRemakeConditioning": "Aeris Remake Conditioning (Viggle)",
                              "AerisRemakeKeyframeUntil": "Aeris Remake Keyframe Until (Viggle)", "AerisRemakeNoise": "Aeris Remake Noise (Viggle)",
                              "AerisKandinskySR": "Aeris Kandinsky ImageSR 2.0", "AerisFitPixels": "Aeris Fit Pixels",
                              "AerisPatchBack": "Aeris Patch Back", "AerisZoneCrop": "Aeris Zone Crop",
                              "AerisZonePaste": "Aeris Zone Paste", "AerisSaveMask": "Aeris Save Mask"}
log.info("aeris: MiniMax H3 Diffusers LoRA names enabled")
