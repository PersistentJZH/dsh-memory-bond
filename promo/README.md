# DSH Memory Bond 中文宣传片

当前审片版本是工作篇的前 10 秒。小林在「活动报名」新对话里拿到两行周报，第 7 秒切回「内容运营」里说过的「以后叫我小林。」。[播放样片](work-opening-zh/out/DSH-Memory-Bond-工作篇-开头10秒.mp4)　[单听混音](work-opening-zh/out/mix.wav)

## 在另一台电脑继续

在装有 Git LFS、Node.js 24 和 npm 的电脑上执行以下命令。原始 ProRes 录屏和交付 ZIP 由 Git LFS 保存。

```sh
git lfs install
git clone --single-branch --branch codex/promo-video-zh https://github.com/PersistentJZH/dsh-memory-bond.git
cd dsh-memory-bond/promo/work-opening-zh
git lfs pull
npm ci
npm run studio
```

在 Remotion Studio 里选择 `WorkOpeningZH`。镜头、字幕和音量写在 `edit.json` 里。改完后在同一目录运行 `npm run render`，新 MP4、混音、分轨和 SRT 都会写到 `out/`。在 macOS 或 Linux 上也可以直接运行 `./render.sh`。[工程说明与文件索引](work-opening-zh/README.md)

## 接下来拍哪一镜

长版按 4 分钟设计，前 10 秒已导出，等待审片。下一镜是 **0:10–0:22**。先拍「活动报名」旧会话中约定的两个栏目，然后切回成稿，让观众看见输入先说下周，助手却把本周交付写在第一行。**0:22–0:35** 再展开「本轮记忆回执」，从设置中的「来源」回到原对话。[长版分镜与逐句配音（Word）](DSH-Memory-Bond-长版宣传片拍摄方案.docx)

换机补录来源镜头时，在同一份 DSH 演示配置里创建「内容运营」和「活动报名」两个可写项目。先在「内容运营」发「以后叫我小林。」并留好这段对话。再到「活动报名」的旧会话约定周报先写「本周交付」，再写「下周第一件事」，每个栏目各占一个列表项，栏名加粗。保留两段对话，再在「活动报名」开新会话发送下句。新导出的插件记忆包会把来源引文留在录制设备，拍来源原话需要保留本机的原始对话。

> 下周一发邀请，报名页今天上线。给我一份周报确认稿，开头照旧称呼我。

配音参考和原配乐在 `work-opening-zh/assets/audio/`，现有两句干声在 `work-opening-zh/voice/`。渲染会直接读取音频。需要配新台词时，可用 `work-opening-zh/scripts/voice.py` 和同一份 `voice-reference.wav` 续录，制作时使用的模型为 `mlx-community/Qwen3-TTS-12Hz-1.7B-Base-4bit`。[工作篇录制与配音说明](work-opening-zh/README.md#配音与验片)

早期「菜谱／旅行」试听、原制作包和三个界面剪辑版本保存在 `opening-zh/`。两份拍摄方案和历次可编辑的交付 ZIP 也在本目录。[早期开头工程](opening-zh/README.md)　[早期拍摄方案（Word）](DSH-Memory-Bond-中文拍摄方案.docx)
