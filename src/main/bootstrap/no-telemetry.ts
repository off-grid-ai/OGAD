// The app sends nothing about its use unless the person turns on analytics. Some libraries inside it, and inside the
// engines and tools it starts, report by themselves; these are their own off switches. Every program the app starts
// inherits them. They have to be set before any of those libraries loads, so the app's first import brings them.
export const REPORTS_OFF = {
  // ONNX Runtime: usage data and a device ID to Microsoft, from Linux and macOS.
  ORT_DISABLE_TELEMETRY: '1',
  // The same on Windows, where the switch above does nothing: it never registers with Windows' own reporting.
  ORT_RUNNING_UNIT_TESTS: '1',
  // LangChain: every prompt and answer to LangSmith, on a computer where someone set these for their own work.
  LANGSMITH_TRACING: 'false',
  LANGSMITH_TRACING_V2: 'false',
  LANGCHAIN_TRACING: 'false',
  LANGCHAIN_TRACING_V2: 'false',
  // Python engines: Hugging Face's libraries, vLLM, and tools that follow the shared switch.
  HF_HUB_DISABLE_TELEMETRY: '1',
  VLLM_NO_USAGE_STATS: '1',
  DO_NOT_TRACK: '1'
} as const

Object.assign(process.env, REPORTS_OFF)
