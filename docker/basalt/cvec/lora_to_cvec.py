"""OpenUncensored's rank-2 LoRA (an ablation of a plane per layer, on every residual writer of layers 8-33) as a control
vector GGUF for --cvec-mode project: per layer the plane's orthonormal basis, direction.<l> and direction2.<l>, unit
vectors (scale 1 = the plane removed from the residual after the layer's writes).
usage: lora_to_cvec.py ADAPTER.safetensors OUT.gguf"""
import json, re, struct, sys
import numpy as np
p, out = sys.argv[1], sys.argv[2]
with open(p, "rb") as f:
    n = struct.unpack("<Q", f.read(8))[0]; hdr = json.loads(f.read(n)); base = 8 + n
def get(name):
    t = hdr[name]; a, b = t["data_offsets"]
    with open(p, "rb") as f:
        f.seek(base + a); raw = f.read(b - a)
    assert t["dtype"] == "F32"
    return np.frombuffer(raw, dtype=np.float32).reshape(t["shape"])
lay = {}
for k in hdr:
    m = re.search(r"layers\.(\d+)\..*\.lora_B", k)
    if m: lay.setdefault(int(m.group(1)), []).append(get(k))
tensors = []
for l in sorted(lay):
    U, S, _ = np.linalg.svd(np.concatenate(lay[l], axis=1).astype(np.float64), full_matrices=False)
    assert S[2] < 1e-3 * S[0], (l, S[:4])
    tensors.append((f"direction.{l}", U[:, 0].astype(np.float32)))
    tensors.append((f"direction2.{l}", U[:, 1].astype(np.float32)))
def s_(x): b = x.encode(); return struct.pack("<Q", len(b)) + b
kv = [("general.architecture", 8, s_("controlvector")), ("controlvector.model_hint", 8, s_("qwen4exp")),
      ("controlvector.layer_count", 4, struct.pack("<I", len(lay)))]
ALIGN = 32
buf = bytearray(b"GGUF" + struct.pack("<I", 3) + struct.pack("<Q", len(tensors)) + struct.pack("<Q", len(kv)))
for k, t, v in kv: buf += s_(k) + struct.pack("<I", t) + v
off = 0; data = bytearray()
for name, a in tensors:
    buf += s_(name) + struct.pack("<I", 1) + struct.pack("<Q", a.size) + struct.pack("<I", 0) + struct.pack("<Q", off)
    raw = a.tobytes(); data += raw; pad = (-len(raw)) % ALIGN; data += b"\0" * pad; off += len(raw) + pad
buf += b"\0" * ((-len(buf)) % ALIGN)
open(out, "wb").write(bytes(buf) + bytes(data))
print(f"{out}: {len(tensors)} tensors, layers {min(lay)}..{max(lay)}, n_embd {tensors[0][1].size}")
