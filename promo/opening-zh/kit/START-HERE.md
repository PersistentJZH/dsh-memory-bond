# DSH Memory Bond 宣传片｜本地 Agent 制作任务

请直接用本包的真实素材做一支 35–40 秒的中文开源产品宣传片，目标 38.4 秒、1920×1080、30 fps。观看者是初次接触插件的 DeepSeek Harness 用户。让他在前几秒看到助手换项目还能叫出「小林」，接着知道怎么验证、怎么安装。请实际渲染成片，并交付可继续修改的剪辑工程。

## 包里的素材怎么用

| 文件 | 用途 |
| --- | --- |
| source/demo-zh.mp4 | 中文原始录屏，来自仓库 docs/media/memory-bond-name-zh.mp4，1280×842、30 fps、约 38.13 秒。优先从这里剪，保留真实界面。 |
| reference/first-cut.mp4 | 第一版 38.4 秒初剪，参考画面布局、镜头次序和片尾。使用这一文件的画面时将其音轨静音。 |
| reference/latest-mix.wav | 最后一次 12.3 秒试听，听人声的语气、人声与配乐的远近。 |
| audio/voice-reference.wav | 从最后一次试听中分离并裁出的单声道人声，可作为同一合成说话人的参考。对应的准确文本见下。 |
| audio/music-38s.flac | 38.4 秒、48 kHz 的原创无口播配乐。按最后试听的旋律与音色延展，此次交接已单独导出，可直接铺底。 |
| voice-style.txt | 最后一次男声试读实际使用的完整 VoiceDesign 提示词。 |
| score.py | 可修改时长、配器和旋律的配乐生成脚本。 |

## 剪辑提示词

用 React + Remotion 编排，FFmpeg 合成音轨和导出。先逐镜查看原始录屏。下面的时间是成片时间，源素材秒数是找镜头的近似位置，请按真实动作定入点。

| 成片 | 镜头和讲述重点 |
| --- | --- |
| 0–4 秒 | 先放旅行项目中助手回答「小林」的真实画面，右侧放大回答，左侧用一句「换了项目，还记得我？」建立悬念。对应原片约 18–21 秒。 |
| 4–12 秒 | 倒回菜谱项目输入「以后叫我小林」，再切到旅行项目的新对话。把项目名称与关键文字放大到能读清。对应原片约 8–20 秒。 |
| 12–20 秒 | 展开回答下方的「本轮记忆回执」，停在送达记录上，让观众看懂这轮模型请求收到了哪条记忆。对应约 20–26 秒。 |
| 20–28 秒 | 到「设置 → 记忆」，展开「小林」条目，露出来源里的原话「以后叫我小林」。说到「原话」时画面正好落在原句上。对应约 27–38 秒。 |
| 28–35 秒 | 快进到插件页，依次展示输入包名、安装、立即启用。给包名 dsh-memory-bond 留出阅读时间。对应原片开头约 0–7 秒。 |
| 35–38.4 秒 | 定格项目名 DSH Memory Bond、副标题「DeepSeek Harness 的本地优先记忆插件」、npm 包名和仓库短地址。 |

参考初剪的深墨绿、暖白与少量金色。保持录屏宽高比，裁切或局部放大对准当前动作，一次只强调一处。源录屏底部已有一行说明，裁切时保住必要的界面，再单独排与本次旁白一致的字幕。给「小林」、回执、来源和「立即启用」各留一眼能读完的时间。

中文 README 说明全局称呼可在同一份 DSH 配置下跨项目使用。演示时把「本轮送达」和「来源原话」分别落在对应镜头上。

## 中文配音

**声音方向**：一位开源项目作者坐在同事身边演示。中低音男声，亲切、利落，嘴离麦克风近。讲到「还真记得」才稍稍抬起语气，说「你看」时像指向屏幕。全片维持同一个说话人。

**12 秒试听实际台词**（audio/voice-reference.wav 的 ref_text）

> 上个会话，我让它叫我小林。换了个项目，它还真记得。你看，点开这条记忆回执，这就是我当时说的原话。

**给整片的建议口播**（按真实画面微调，保留停顿）

> 换了个项目，它怎么还记得我叫小林？
>
> 上个会话，我只说了一句，以后叫我小林。现在换到旅行项目，再问一次。你看，它还真记得。
>
> 点开这条记忆回执，就知道这次回答收到了哪条记忆。在设置里展开「小林」，我当时说的原话也在这儿。
>
> 想试试？在插件页输入屏幕上的包名，点安装，再点立即启用。
>
> 我们下个对话见。

最后一句可让位给音乐和片尾留白。按实际朗读时长定字幕和切点。音画冲突时先简化台词，再微调镜头长度。

**生成路径**

- 最新试听实际用了 CrispASR 0.8.56 的 qwen3-tts-1.7b-voicedesign 后端、独立的 12 Hz codec、普通话、seed 57。提示词逐字保存在 voice-style.txt。与本包同一文本和 seed 最适合先做短样对照。
- 要给全片保持相同音色，优先使用 Qwen3-TTS-12Hz-1.7B-Base，把 audio/voice-reference.wav 和上面的 ref_text 建立成一次可复用的 voice clone prompt，再给整段或几个语义段落生成旁白。这是基于原合成男声的续写方法。VoiceDesign 也可以一次生成整段。更换后端、权重或随机采样会带来细微差异，以参考音色和实际听感为准。
- 在本机使用 CrispASR 复做 12 秒试听的人声时，先放好相应的 VoiceDesign GGUF 模型和 codec。以下为 Bash / zsh 命令，crispasr 在 PATH 时可运行。Windows 可在 WSL 里执行，或让本地 agent 改为原生 PowerShell 参数。输出 voice-take.wav 为合成干声。
  
```bash
crispasr --backend qwen3-tts-1.7b-voicedesign \
  -m models/qwen3-tts-12hz-1.7b-voicedesign-q8_0.gguf \
  --codec-model models/qwen3-tts-tokenizer-12hz.gguf \
  --language zh --speaker-identity synthetic --seed 57 -t 4 \
  --instruct "$(cat voice-style.txt)" \
  --tts '上个会话，我让它叫我小林。换了个项目，它还真记得。你看，点开这条记忆回执，这就是我当时说的原话。' \
  --tts-output voice-take.wav
```

## 配乐与混音提示词

直接用 audio/music-38s.flac；需要改长度时，安装 numpy、scipy 后运行 `python score.py --seconds 38.4 --out music.wav`。试听中的配乐是程序作曲与合成。给音乐工具重做时可用这段风格描述：

> 为一款本地优先的开发者记忆插件做约 86 BPM、4/4 拍的极简电子配乐。柔和、短促的合成器脉冲带出节奏，温暖的持续和弦托底，低频干净，鼓点轻。用 A–C♯–B 三个音做一个小主题，在「它还真记得」之后的空隙再回来一次。说话时收住旋律，结尾让主题轻轻落定。纯器乐，近听清晰。

旁白居中。如需复现最终试听的处理，先针对实际噪声轻度降噪，保留字头，再参考 68 Hz 高通、295 Hz 约 −1.9 dB、2.25 kHz 约 +1.25 dB、7.6 kHz 以上约 −1.9 dB。以口播段的均方根电平为准，音乐约低于人声 15 dB；停顿和片尾可缓慢回升。整片综合响度瞄准 −16.5 LUFS，真峰值约 −1.5 dBTP 或更低。以最终试听作音量参照。混用独立干声和伴奏即可。

## 导出

导出 `dsh-memory-bond-promo-zh.mp4`（H.264，AAC 立体声，48 kHz）和可重渲染的 Remotion 工程。用 ffprobe 核对时长、分辨率和声道。抽查回答「小林」、回执、来源、安装四处的字幕与落点；耳机或普通扬声器上以正常音量复听一次。交付成片和一条本机重渲染命令。

## 对照资料

- 项目与中文说明：https://github.com/PersistentJZH/dsh-memory-bond/blob/main/README.zh-CN.md
- 语音模型、VoiceDesign 与复用合成声音示例：https://github.com/QwenLM/Qwen3-TTS
- CrispASR 后端说明：https://github.com/CrispStrobe/CrispASR/blob/main/docs/tts.md
- 语音权重：https://huggingface.co/cstr/qwen3-tts-1.7b-voicedesign-GGUF
- Codec：https://huggingface.co/cstr/qwen3-tts-tokenizer-12hz-GGUF
- Remotion 渲染：https://www.remotion.dev/docs/renderer/render-media
