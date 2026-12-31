# Recommended model catalog

Off Grid AI Desktop ships its own catalog and fetches `models.json` from `main` only when someone
clicks **Check for new models** on the Models screen. A model added here reaches every install
without a release.

- List only models added after the last release. The app already ships its own catalog.
- Fast, Balanced and Best are picked on each machine from every model here and in the app, by
  its own memory. A model needs `publicScore`, `quality`, `params` and file `sizeBytes` to be picked.
  `publicScore` is its score on the Artificial Analysis Progress Index
  (artificialanalysis.ai/evaluations/artificial-analysis-progress-index), read from the page, never estimated. It alone
  sets the order, and a chat model without one is never picked. `quality` ranks picks in apps released before it.
  Other kinds use their own public test: image, video and voice, the Artificial Analysis arena vote; transcription, 100
  minus the average word error rate on the Open ASR Leaderboard. There, a model without a score only fills an empty slot.
- An entry with the same `id` as a bundled model replaces it. Entries never remove a model.
  To retire one, set `supersededBy`.
- An entry with a missing or wrong required field is skipped. Required: `id`, `name`, `kind`
  (`text`, `vision`, `computer_use`, `image`, `voice`, `transcription`), and `files` (each with
  `name` and an `https://` `url`). Other fields follow `ModelEntry` in `@offgrid/models`.
- Raise `schemaVersion` only for a breaking change. Older apps then ignore the file.

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-10-21",
  "sections": {
    "models": [
      {
        "id": "unsloth/Example-4B-GGUF",
        "name": "Example 4B",
        "kind": "vision",
        "org": "Qwen",
        "description": "Fast reasoning with vision",
        "params": 4,
        "minRamGb": 8,
        "quant": "Q4_K_M",
        "publicScore": 231,
        "quality": 30,
        "releaseDate": "2026-10-20",
        "isNew": true,
        "files": [
          {
            "name": "Example-4B-Q4_K_M.gguf",
            "url": "https://huggingface.co/unsloth/Example-4B-GGUF/resolve/main/Example-4B-Q4_K_M.gguf",
            "sizeBytes": 2500000000,
            "role": "primary"
          },
          {
            "name": "mmproj-Example-4B-F16.gguf",
            "url": "https://huggingface.co/unsloth/Example-4B-GGUF/resolve/main/mmproj-F16.gguf",
            "sizeBytes": 600000000,
            "role": "mmproj"
          }
        ]
      }
    ]
  }
}
```
