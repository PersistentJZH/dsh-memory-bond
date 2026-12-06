# DSH Memory Bond 工作篇开头

10.00 秒，1920 × 1080，30 fps。打开 `out/DSH-Memory-Bond-工作篇-开头10秒.mp4` 即可审片。前 7 秒是「活动报名」新对话写好的周报，后 3 秒是「内容运营」旧对话中的「以后叫我小林。」。

## 重新渲染

在解压后的 `work-opening-zh` 目录运行以下命令。首次运行会按锁文件安装依赖。制作环境使用 macOS、Node.js 24、npm 和 Google Chrome。

```sh
./render.sh
```

如需边看边改，运行 `./render.sh --studio` 打开 Remotion Studio。字幕文字、样式和高亮可在 Studio 中预览。调整剪辑范围、取景框或音量后，重新运行同一条命令，使源帧和混音更新。若需要指定浏览器，可用 `REMOTION_BROWSER_EXECUTABLE` 指向本机 Chromium 或 Chrome 的可执行文件。

## 剪辑和声音怎么改

| 文件 | 可调整的内容 |
| --- | --- |
| `edit.json` | 每个镜头的起止帧、原片入点、取景框、字幕、强调线、配音入点、语速与配乐推子。帧号从 0 开始，出点属于下一镜。裁切值依次为原片像素坐标 x、y、宽、高。 |
| `src/index.jsx`、`src/opening.css` | Remotion 镜头编排、栏目标识、字幕排版和强调线样式。 |
| `assets/capture/weekly.mov` | 活动报名项目原始窗口录屏，2560 × 1396，30 fps，ProRes 4444，8.90 秒。 |
| `assets/capture/original.mov` | 内容运营项目原始窗口录屏，同规格，5.20 秒。蓝色文字选区来自桌面应用内的实际拖选。 |
| `voice/promise-157.wav`、`voice/name-57.wav` | 两句未混音的配音原始录次。 |
| `assets/audio/` | 原配乐 `music-38s.flac`、参考音色 `voice-reference.wav`、语气与混音参考 `latest-mix.wav`。 |
| `out/voice.wav`、`out/music.wav` | 两条均从 0 秒开始、长 10 秒的独立分轨。已应用剪辑、入点和各自的增益，导入剪辑软件即可对齐。 |
| `out/mix.wav`、`out/captions.zh.srt` | 经过总线响度处理的 48 kHz、24 位立体声混音和可单独导入的中文字幕。 |

## 本次录制

本机 DeepSeek Harness Desktop 0.2.2-rc.5 使用独立演示配置，安装从主分支提交 `55393058` 构建的 Memory Bond 1.2.0，使用已配置的 DeepSeek-V4.1-Flash 完成真实对话。录制时在 DSH「通用设置」将会话字号设为 22 px，再用 macOS ScreenCaptureKit 录制 Retina 窗口。两段素材均保留原始操作，最紧的取景框宽 1984 像素，成片宽 1920 像素。附有本次使用的原生窗口录制工具源码 `scripts/record-window.swift`。

在「内容运营」中发出「以后叫我小林。」后，在「活动报名」另一次对话中约定周报先写「本周交付」，再写「下周第一件事」，两个栏目各用一行列表并加粗栏名。拍摄输入为「下周一发邀请，报名页今天上线。给我一份周报确认稿，开头照旧称呼我。」当轮回执显示称呼、栏目顺序、排版三条记忆均为「正文已送达」。片中保留实际回复的原文。

## 配音与验片

> 这个插件能让你的 DSH 更聪明，更懂你，帮你把工作做得更好。你看，「小林」，我只说过一次。

两句均用制作包的人声参考及其准确转写，在本机用 Qwen3-TTS Base 1.7B 的 MLX 4-bit 版本生成。第一句使用 seed 157，第二句使用 seed 57。需要重录时，在装有 `mlx-audio==0.6.9` 的环境运行 `scripts/voice.py`，用 `--model` 指定本地模型目录，`--seed` 指定录次，`--out` 可选择新的输出目录。

FFmpeg 直接铺入所给 FLAC 的开头。用有口播的同一批 20 毫秒窗口测得音乐比人声低 15.0 dB，末尾小幅抬升后淡出。导出 MP4 的综合响度为 −16.7 LUFS，真峰值为 −1.8 dBTP。「小林」的音节在约 7.0 秒进入，画面同帧切回旧项目。渲染脚本会逐帧比对 DSH 画面，随后核验时长、帧数、分辨率和音频规格。
