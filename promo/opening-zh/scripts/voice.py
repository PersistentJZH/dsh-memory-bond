"""Optional voice take generation on Apple Silicon with mlx-audio==0.6.9."""
import argparse
import wave
from pathlib import Path

import mlx.core as mx
import numpy as np
from mlx_audio.tts.utils import load_model

ROOT = Path(__file__).resolve().parents[1]
REF_TEXT = "上个会话，我让它叫我小林。换了个项目，它还真记得。你看，点开这条记忆回执，这就是我当时说的原话。"
SCRIPT = "换了个项目，它还真记得我叫小林。上个会话，我就说了一句：以后叫我小林。"


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--model", required=True, help="Local Qwen3-TTS-12Hz-1.7B-Base-4bit directory")
    args.add_argument("--seed", type=int, default=57)
    args.add_argument("--out", type=Path)
    options = args.parse_args()
    output = options.out or ROOT / "voice" / f"take-{options.seed}.wav"
    model = load_model(str(Path(options.model).resolve()))
    if model.config.tts_model_type != "base" or not model.speech_tokenizer.has_encoder:
        raise ValueError("This take requires a Qwen3-TTS Base model with its reference-audio encoder.")
    mx.set_cache_limit(400 * 1024**2)
    mx.random.seed(options.seed)
    results = model.generate(
        text=SCRIPT,
        lang_code="chinese",
        ref_audio=str(ROOT / "kit" / "audio" / "voice-reference.wav"),
        ref_text=REF_TEXT,
        temperature=0.76,
        top_p=0.95,
        top_k=50,
        max_tokens=190,
        verbose=False,
    )
    samples = np.concatenate([np.asarray(r.audio, dtype=np.float32).reshape(-1) for r in results])
    if not len(samples) or not np.isfinite(samples).all():
        raise ValueError("Invalid voice take")
    with wave.open(str(output), "wb") as out:
        out.setparams((1, 2, model.sample_rate, 0, "NONE", "not compressed"))
        out.writeframes(np.rint(np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
    print(f"{len(samples) / model.sample_rate:.3f} s / {output}", flush=True)


if __name__ == "__main__":
    main()
