// A model as it is handed to another engine or computer: its files on disk, by name and size.
export type TransferableModelSource = 'catalog' | 'downloaded' | 'local'

export interface TransferableModelFile {
  name: string
  sizeBytes: number
  path: string
}

export interface TransferableModel {
  id: string
  familyId: string
  packageIdentity?: string
  name: string
  kind: string
  source: TransferableModelSource
  files: TransferableModelFile[]
}
