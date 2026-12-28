/* eslint-disable @typescript-eslint/explicit-function-return-type -- Electron-builder loads this hook directly as JavaScript. */
import fs from 'node:fs'
import path from 'node:path'
import {
  assertAsarArchiveInventory,
  verifyDmgArtifact,
  verifyReleaseDmgArtifact,
  verifyReleaseZipArtifact,
  verifyZipArtifact
} from './lib/macos-artifact-integrity.mjs'
import { releaseTeamIdForEnvironment } from './lib/macos-app-trust.mjs'

export default async function verifyElectronBuilderArtifact(event) {
  const artifact = event.file.toLowerCase()
  const asarOnlyArtifact =
    artifact.endsWith('.exe') || artifact.endsWith('.appimage') || artifact.endsWith('.deb')
  if (!artifact.endsWith('.dmg') && !artifact.endsWith('.zip') && !asarOnlyArtifact) {
    return
  }

  // nsis-web stores its payload in dist/nsis-web, while the staged app stays in
  // dist/win-unpacked. The target output directory is not the app directory.
  const packageOutDir =
    event.target.name === 'nsis-web' ? path.dirname(event.target.outDir) : event.target.outDir
  const appOutDir = event.packager.computeAppOutDir(packageOutDir, event.arch)
  const resourcesDir = asarOnlyArtifact
    ? path.join(appOutDir, 'resources')
    : path.join(appOutDir, `${event.packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
  if (fs.existsSync(path.join(resourcesDir, 'bin', 'onnx-cuda'))) {
    throw new Error('installer input includes optional GPU runtime: bin/onnx-cuda')
  }
  if (asarOnlyArtifact) {
    assertAsarArchiveInventory(path.join(appOutDir, 'resources', 'app.asar'))
    const executable = artifact.endsWith('.exe') ? 'llama-server.exe' : 'llama-server'
    const required = [
      ...['llama', 'llama-cpu'].map((variant) =>
        path.join('bin', variant, executable)
      )
    ]
    if (artifact.endsWith('.exe')) {
      required.push(
        path.join('bin', 'whisper-cpu', 'whisper-cli.exe'),
        path.join('bin', 'whisper-vulkan', 'whisper-cli.exe'),
        path.join('bin', 'whisper-vulkan', 'whisper-server.exe'),
        path.join('bin', 'sd', 'sd-cli.exe'),
        path.join('bin', 'sd-cpu', 'sd-cli.exe'),
        path.join('bin', 'ffmpeg.exe'),
        // Signs the AI label into exported videos: a release without it must fail.
        path.join('bin', 'c2patool.exe'),
        path.join('bin', 'kev-local-server.py')
      )
    }
    if (artifact.endsWith('.appimage') || artifact.endsWith('.deb')) {
      required.push(
        path.join('bin', 'whisper', 'whisper-cli'),
        path.join('bin', 'whisper-cpu', 'whisper-cli'),
        path.join('bin', 'whisper', 'LICENSE'),
        ...['llama', 'whisper'].map((folder) =>
          path.join('bin', folder, 'libvulkan.so.1')
        ),
        path.join('bin', 'ffmpeg'),
        path.join('bin', 'licenses', 'ffmpeg.txt'),
        path.join('bin', 'c2patool'),
        path.join('bin', 'licenses', 'c2patool.txt'),
        path.join('bin', 'sd', 'sd-cli'),
        path.join('bin', 'sd', 'sd-server'),
        path.join('bin', 'sd', 'libgomp.so.1'),
        path.join('bin', 'sd', 'libvulkan.so.1'),
        path.join('bin', 'licenses', 'libgomp1.txt'),
        path.join('bin', 'licenses', 'libvulkan1.txt'),
        path.join('bin', 'executorch-speech'),
        path.join('bin', 'kev-local-server.py'),
        path.join('speech-assets', 'index.json')
      )
    }
    for (const relative of required) {
      const file = path.join(appOutDir, 'resources', relative)
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        throw new Error(`installer input is missing required runtime: ${relative}`)
      }
    }
    // sd-cli and sd-server are built static (fetch-image-linux.sh), so the Vulkan backend lives
    // inside each binary rather than in a libggml-vulkan.so beside them.
    if (artifact.endsWith('.appimage') || artifact.endsWith('.deb')) {
      for (const binary of ['sd-cli', 'sd-server']) {
        const relative = path.join('bin', 'sd', binary)
        if (!fs.readFileSync(path.join(appOutDir, 'resources', relative)).includes('ggml_backend_vk_reg')) {
          throw new Error(`installer input has no Vulkan backend in ${relative}`)
        }
      }
    }
    const optionalGpuFolders = [
      'llama-cuda',
      'cuda-runtime',
      'sd-cuda',
      'kev-runtime',
      ...(artifact.endsWith('.exe') ? ['whisper'] : ['whisper-cuda'])
    ]
    for (const folder of optionalGpuFolders) {
      if (fs.existsSync(path.join(appOutDir, 'resources', 'bin', folder))) {
        throw new Error(`installer input includes optional GPU runtime: bin/${folder}`)
      }
    }
    if (artifact.endsWith('.appimage') || artifact.endsWith('.deb')) {
      const libvipsDir = path.join(
        appOutDir,
        'resources',
        'app.asar.unpacked',
        'node_modules',
        '@img',
        'sharp-libvips-linux-x64',
        'lib'
      )
      const hasLibvips =
        fs.existsSync(libvipsDir) &&
        fs.readdirSync(libvipsDir).some((name) => {
          const file = path.join(libvipsDir, name)
          return /^libvips-cpp\.so\.\d+(?:\.\d+)*$/.test(name) && fs.statSync(file).isFile()
        })
      if (!hasLibvips) {
        throw new Error('installer input is missing the unpacked Sharp libvips library')
      }
    }
    console.log('[artifact-integrity] installer input passed ASAR and native-runtime inventory')
    return
  }

  const referenceBundle = path.join(appOutDir, `${event.packager.appInfo.productFilename}.app`)
  const releaseTeamId = releaseTeamIdForEnvironment(process.env)

  console.log(`[artifact-integrity] verifying ${path.basename(event.file)} before publication`)
  if (artifact.endsWith('.dmg')) {
    if (releaseTeamId) {
      await verifyReleaseDmgArtifact(event.file, referenceBundle, releaseTeamId)
      console.log('[artifact-integrity] DMG contains the Developer ID signed, notarized app')
    } else {
      await verifyDmgArtifact(event.file, referenceBundle)
      console.log('[artifact-integrity] DMG bundle matches the locally signed packaged app')
    }
    return
  }

  if (releaseTeamId) {
    await verifyReleaseZipArtifact(event.file, referenceBundle, releaseTeamId)
    console.log('[artifact-integrity] updater ZIP contains the Developer ID signed, notarized app')
  } else {
    await verifyZipArtifact(event.file, referenceBundle)
    console.log('[artifact-integrity] updater ZIP matches the locally signed packaged app')
  }
}
