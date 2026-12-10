# Olares One Market

An app store for the **Olares One**: a mini PC with an RTX 5090 Laptop GPU (24 GB), 96 GB of DDR5 and a Core Ultra 9 275HX.
Every app is tuned and measured on that machine. Large models run on [anaelith](https://github.com/aamsellem/anaelith), our
fork of the Basalt inference engine, and register with Olares Router so that your other apps can call them.

## Add it to your Olares

In **Market → Settings → Add source**, enter:

```
https://orales-one-market.aamsellem.workers.dev
```

The apps appear within five minutes, next to the official catalog. Each one downloads its model on first launch.

## Highlights

| App | What it runs | Measured on the One |
|---|---|---|
| **Anaelith DeepSeek Duo** (Master + Worker) | DeepSeek-V4.1-Flash, a 299 GB model, split over **two** Olares Ones linked by a Thunderbolt cable | 72 to 80 tokens/s with thinking on, pictures, 1M-token context (11 tokens/s on one One) |
| **Qwen4-35B-A3B** | Qwen4 35B on anaelith, DFlash 2 drafter | 646 tokens/s on structured output, 1M-token context, vision |
| **Qwen3.8-Flash-Next** | a ~180B mixture of experts on one machine | 177 tokens/s, two conversations at once |
| **Gemma 4 26B A4B** | Google's MoE on anaelith | 285 to 312 tokens/s, 262K context |
| **Inkling 2 Mini** | Thinking Machines' model on anaelith | about 205 tokens/s |
| **Qwen3.8-27B** | a dense 27B on anaelith | 115 tokens/s, 262K context |
| **DeepSeek Harness** | DeepSeek's open-source coding agent in the browser, on your local models | a web server the agent starts gets its own address on your Olares |
| **Aéris Studio** | a local image and video studio | references, storyboards, takes, REST API |
| **Neural Play One** | your PS5 in the browser, with DLSS 5 neural rendering on the stream | |

## The catalog

The categories are those of the Market sidebar.

- **Chat & Agents:** Qwen4-35B-A3B, Qwen3.8-Flash-Next, Qwen3.8-27B, Gemma 4 26B A4B, Inkling 2 Mini.
- **Coding:** DeepSeek Harness, Qwen3-Coder-Next 40B (262K context), DeepSeek-V4.1-Flash ISTA-DAS Coder.
- **Multi-Device:** Anaelith DeepSeek Duo Master and Worker, one model on two Ones. Install the Worker on the second One
  and the Master on the first; the cable goes between their Thunderbolt 5 ports.
- **Light Models:** Gemma 4 12B, LFM3 1.7B (a small agent model for Router), Nemotron 3 Nano 4B.
- **Voice & Audio:** OmniVoice (646 languages, voice cloning), Qwen3-TTS, Voxtral ASR, realtime ASR and TTS, LFM3 Omni,
  Gemma 4 with audio input.
- **Creative:** Aéris Studio, ACE-Step 1.5 XL (music).
- **Games:** Neural Play One.
- **Uncensored:** Qwen4-35B-A3B with a refusal ablation you switch per request, Inkling 2 Mini Unbound, and two abliterated
  models.
- **Experimental:** Nemotron Diffusion 14B, Racka 4B.
- **Archive:** earlier llama.cpp, vLLM and ExLlamaV3 apps, kept for those who still run them.

The figures in each app's page come from the same machine: speed through the app's own server, the context the app
opens, and what was traded for it where something was (a lighter quantization, a faster routing).

## How it is built

A Cloudflare Worker serves the Olares Market source API from this repository. Each app is a Helm chart
(`Chart.yaml`, `OlaresManifest.yaml` with apiVersion v3, `templates/`), and `scripts/build-catalog.js` turns them into the
catalog the worker serves.

```bash
npm install
npm run dev      # the worker on localhost:8787
npm run deploy   # build the catalog and deploy to Cloudflare
```

| Method | Path | What it returns |
|---|---|---|
| GET | `/api/v1/appstore/hash?version=X` | the catalog's hash, for Olares' five-minute sync |
| GET | `/api/v1/appstore/info?version=X` | every app's summary |
| POST | `/api/v1/applications/info` | the full details of up to ten apps |
| GET | `/api/v1/applications/{name}/chart?fileName=X` | an app's chart |
| GET | `/icons/{name}.png` | an app's icon |

## The hardware

- **GPU:** RTX 5090 Laptop GPU, 24 GB GDDR7, Blackwell (sm_120)
- **CPU:** Core Ultra 9 275HX, 24 cores
- **RAM:** 96 GB DDR5 5600
- **Link between two Ones:** Thunderbolt 5, 2 × 40 Gb/s

## Related

- [anaelith](https://github.com/aamsellem/anaelith): the inference engine behind the large models here.
- [olares-market](https://github.com/aamsellem/orales-market): apps for any Olares hardware.

## License

MIT
