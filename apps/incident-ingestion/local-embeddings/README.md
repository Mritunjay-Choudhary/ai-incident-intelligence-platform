# Offline MiniLM runtime

Run these commands from `apps/incident-ingestion/local-embeddings` on the trusted Node 24 host that runs memory jobs.

```sh
npm ci --ignore-scripts
npm run provision
npm run verify
```

The first two commands need registry and model repository access. The explicit provisioner downloads the four files listed in [manifest.js](manifest.js) into the ignored `models/pinned` directory. Each file must match the pinned size and SHA-256 digest. Keep the model directory read-only for the runtime account. For an offline deployment, provision on an equivalent connected host and transfer the verified files and installed dependencies privately. Keep the same OS, architecture and Node version.

The runtime uses [Transformers.js 4.3.2](https://www.npmjs.com/package/@huggingface/transformers/v/4.3.2) and the [pinned Xenova MiniLM conversion](https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/751bff37182d3f1213fa05d7196b954e230abad9). Both declare Apache-2.0. Preserve applicable licenses and notices if distributing these files. No model weights are committed. Native ONNX Runtime 1.30.0 CPU inference was verified on Windows x64 with Node 24.21.0. Other platforms require their own verification, especially musl-based containers.

Each embedding uses a disposable process with a 15-second deadline, a 2,048-byte UTF-8 input limit and one CPU thread per ONNX thread pool. The process checks local integrity, disables remote models, caches and fetch, and exposes no database credentials. The q8 model uses mean pooling and L2 normalization. The output must contain exactly 384 finite numbers with unit norm. Changing the model revision, quantization, pooling or tokenization requires a new embedding version and re-evaluation.
