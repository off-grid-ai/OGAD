// ONNX Runtime's official builds send usage data to Microsoft from Linux and macOS, and keep a device ID on disk, from
// the first model on. This switch stops both. Every helper and engine the app starts inherits it.
// It has to be set before the first model runs, so the app's first import brings it.
process.env.ORT_DISABLE_TELEMETRY = '1'
