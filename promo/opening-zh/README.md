# DSH Memory Bond 中文开头试听

10.00 秒，1920 × 1080，30 fps。开场是旅行项目已经给出的回答「小林」。第 4.27 秒切回菜谱项目，第 6.77 秒开始说「以后叫我小林」，镜头跟着原录屏里的输入停在完整句子上。

## DSH 界面版 · 清晰度修订

在本目录运行这一条命令即可导出界面版。

```sh
./render.sh --ui-clear
```

成片是 `out/dsh-memory-bond-opening-ui-clear-zh.mp4`。1920 × 990 的主画面来自真实 DSH 录屏，下方 90 像素用于旁白字幕和产品署名。左侧项目栏固定在原位，右侧分别放大旅行项目的回答和菜谱项目的真实打字过程。

原录屏为 1280 × 842，其中应用界面占 1280 × 778。此次把两处特写控制在原始像素的 2 倍以内，保留聊天提问和完整输入框。FFmpeg 从原视频直接按每帧所需的最终尺寸进行一次 Lanczos 重采样，并对亮度通道做轻度锐化。Remotion 以整数像素定位和裁切这些图像。H.264 使用 CRF 12 导出。

上一版界面布局可用 `./render.sh --ui` 导出。最初的分栏布局可用 `./render.sh` 导出。三版使用同一条混音。各自 MP4 旁的同名 WAV 是送入 AAC 编码器之前的 48 kHz、24 位立体声母带。

本机使用 Node.js 24 和 npm。脚本在首次运行时按锁文件安装 Remotion、FFmpeg 和 ffprobe。macOS 会优先使用已安装的 Google Chrome，其他环境可用 `REMOTION_BROWSER_EXECUTABLE` 指定浏览器，或由 Remotion 准备无头浏览器。可修改的配音干声已随工程附上。

## 修改画面与声音

运行 `./render.sh --ui-clear --studio` 可在 Remotion Studio 逐帧预览清晰度修订版的画面、字幕和混音。更改镜头倍率或源帧后，重新运行此命令可生成新尺寸的图像。

| 位置 | 可修改的内容 |
| --- | --- |
| `edit.json` 中的 `shots` | 两版共用 `sourceFrames`，每一对数依次是成片帧号、原片帧号。此处的 `camera` 和 `underline` 用于首版。帧号从 0 开始。 |
| `interface.json` | 界面版的窗口布局、项目名称提示和关键文字下划线。`camera` 每一行依次是成片帧号、录屏左上角 x、y 和等比放大倍数。 |
| `interface-clear.json`、`scripts/prepare-pixels.mjs` | 清晰度修订版的镜头位置、倍率与原录屏取样。 |
| `edit.json` 中的 `captions` | 字幕文字和起止帧。起始帧包含在显示区间内，结束帧属于下一时刻。 |
| `edit.json` 中的 `voiceEdits` | 两条干声的源入点、出点及在成片中的开始时间，单位为秒。 |
| `edit.json` 中的 `music` | `belowVoiceDb` 控制口播段的电平差。`gainPointsDb` 每一对数是成片秒数和额外增益 dB。`fadeOutSeconds` 控制试听结尾的淡出时长。 |
| `src/InterfaceOpening.jsx`、`src/interface.css` | 界面版的裁切、字幕栏和署名样式。首版的排版在 `src/Opening.jsx` 和 `src/style.css` 中。 |
| `scripts/mix.mjs` | FFmpeg 的旁白均衡、压缩、音乐电平标定和总线响度处理。 |

更改源帧范围或音频参数后，重新运行脚本即可刷新预览素材。`kit/` 中保留了原制作包。录屏取自 `kit/source/demo-zh.mp4`，画面裁掉了原片底部的旧解说字幕。旅行项目的文件夹标签、助手的回答、菜谱项目的输入框和打字过程都取自原录屏。

## 声音

> 换了个项目，它还真记得我叫小林。上个会话，我就说了一句，以后叫我小林。

旁白由同一份 `kit/audio/voice-reference.wav` 和其准确转写，在本机用 Qwen3-TTS-12Hz-1.7B-Base 的 MLX 4-bit 版本生成。两句都取自完整试读，第一句使用 seed 157，第二句使用 seed 57。可选的 `scripts/voice.py` 保存了台词、参考文本和采样参数，使用 mlx-audio 0.6.9，传入本地模型目录和对应的 seed 即可生成干声。

模型标识是 `mlx-community/Qwen3-TTS-12Hz-1.7B-Base-4bit`。制作这支试听的 Mac 已缓存权重，`--model` 可以指向 `~/Library/Caches/dsh-memory-bond-promo/Qwen3-TTS-12Hz-1.7B-Base-4bit`。

配乐直接使用 `kit/audio/music-38s.flac` 的前 10 秒。FFmpeg 以 20 毫秒为窗，用人声高于 −36 dBFS RMS 的时段在两个分轨上测量相同区间，配乐比人声低 15.0 dB。片尾的音乐推子缓升 4.4 dB，最后 0.43 秒淡出。
