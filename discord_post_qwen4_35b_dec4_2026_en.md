Hey all! **Qwen4-35B-A3B** came out yesterday with open weights (Apache 2.0), and it's already on my market for the Olares One. 🚀

🧠 **What's new in this model**
Same shape as Qwen3.5/3.6-35B-A3B (3B active), plus a 20B n-gram table read from the SSD, an MTP head for speculative decoding, **1M tokens of native context**, and image + video input. It's the same family as Qwen3.8-Flash-Next, so Basalt already had most of it: the app runs on Basalt's Qwen4 pull request for now, and will move to anaelith next.

⚡ **Measured on the One** (RTX 5090 Laptop, 24 GB)
- **271 t/s** in conversation, **342 t/s** on structured output, 245 on prose (my Qwen3.5 llama.cpp app: 129)
- Prompt read: ~8,000 t/s up to 131K tokens
- **1M context on the 24 GB card**, every expert on the GPU
- 700K-token prompt read in 135 s, then 113 t/s, and the 3 codes hidden in it found

🧰 **What works**
- Listed in **Olares Router**: Lares, DeepSeek Harness and the other apps can use it directly
- Tool calling (parallel calls), images and video, reasoning effort levels

📦 **Install**
Market → Settings → Add source: `https://orales-one-market.aamsellem.workers.dev`
App: **Qwen4 35B A3B One** (first start downloads a 45 GB pack from Hugging Face).

More in the blog saga coming up. Feedback welcome!
