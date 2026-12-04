# Offline sentence encoders

The optional dsh-memory-bond-model-en and dsh-memory-bond-model-zh packages provide the model weights and vocabulary. Each depends on dsh-memory-bond-onnx for CPU WebAssembly inference. The worker reads installed assets directly from disk.

| Asset | Upstream distribution | SHA-256 |
| --- | --- | --- |
| zh/model.onnx | [Xenova conversion of BAAI/bge-small-zh-v1.5](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781), onnx/model_quantized.onnx | 15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc |
| zh/vocab.txt | Same revision | 45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c |
| en/model.onnx | [Xenova conversion of BAAI/bge-small-en-v1.5](https://huggingface.co/Xenova/bge-small-en-v1.5/tree/ea104dacec62c0de699686887e3f920caeb4f3e3), onnx/model_quantized.onnx | 6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4 |
| en/vocab.txt | Same revision | 07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3 |

BAAI distributes the BGE v1.5 models under the FlagEmbedding MIT license. The ONNX Runtime JavaScript and WASM assets are unmodified distribution files from [Microsoft ONNX Runtime Web 1.22.0](https://www.npmjs.com/package/onnxruntime-web/v/1.22.0). Each language pack includes the model license and hashes. The runtime package includes its license and third-party notices.
