"""Regenerate the Mandarin voice takes with mlx-audio 0.6.9 on Apple Silicon."""
import argparse
import wave
from pathlib import Path

import mlx.core as mx
import numpy as np
from mlx_audio.tts.utils import load_model

ROOT = Path(__file__).resolve().parents[1]
REFERENCE = "上个会话，我让它叫我小林。换了个项目，它还真记得。你看，点开这条记忆回执，这就是我当时说的原话。"
LINES = {
    "promise": "这个插件能让你的 D S H 更聪明，更懂你，帮你把工作做得更好。",
    "name": "你看，小林，我只说过一次。",
}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--seed", type=int, default=57)
    parser.add_argument("--out", type=Path, default=ROOT / "voice")
    options = parser.parse_args()
    options.out.mkdir(parents=True, exist_ok=True)
    model = load_model(str(options.model.resolve()))
    mx.set_cache_limit(400 * 1024**2)
    if model.config.tts_model_type != "base" or not model.speech_tokenizer.has_encoder:
        raise ValueError("The reference recording requires the Base model and its audio encoder.")
    for name, words in LINES.items():
        mx.random.seed(options.seed)
        result = model.generate(
            text=words, lang_code="chinese", ref_audio=str(ROOT / "assets/audio/voice-reference.wav"),
            ref_text=REFERENCE, temperature=0.76, top_p=0.95, top_k=50, max_tokens=190, verbose=False,
        )
        samples = np.concatenate([np.array(r.audio, dtype=np.float32).ravel() for r in result])
        if not samples.size or not np.isfinite(samples).all():
            raise ValueError("The voice take contains invalid samples.")
        output = options.out / f"{name}-{options.seed}.wav"
        with wave.open(str(output), "wb") as wav:
            wav.setparams((1, 2, model.sample_rate, 0, "NONE", "not compressed"))
            wav.writeframes(np.rint(np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
        print(f"{output.name}   {samples.size / model.sample_rate:.3f}s", flush=True)

if __name__ == "__main__":
    main()
