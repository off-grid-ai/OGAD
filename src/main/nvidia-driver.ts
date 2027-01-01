// The driver versions OGAI-E chooses chips by, read at startup, on wake and when the GPU settings open.
import { Drivers, hasNvidiaDriver } from 'ogai-e'

export const drivers = new Drivers()

/** The last read NVIDIA version: 'unknown' when a driver hides it, null until the first read or without one. */
export const cachedNvidiaDriverVersion = (): string | null => drivers.nvidia

export const hasWindowsNvidiaDriver = (): boolean => hasNvidiaDriver('win32')
export const hasLinuxNvidiaDriver = (): boolean => hasNvidiaDriver('linux')

/** Reads the NVIDIA and Intel NPU drivers again. */
export async function readDrivers(): Promise<void> {
  await drivers.read()
}
