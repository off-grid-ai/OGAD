// Every program the app starts gets the off switches of its libraries' own reports, whatever the person's environment
// says. OGAI-E's engines read them; its own tests check that a model then runs without a report.
import { execFileSync } from 'node:child_process'
import { expect, it, vi } from 'vitest'
import { REPORTS_OFF } from '../no-telemetry'

// As a developer's own shell sets it, before the app starts.
vi.hoisted(() => {
  delete process.env.ORT_DISABLE_TELEMETRY
  process.env.HF_HUB_DISABLE_TELEMETRY = '0'
})

it('a program the app starts has every report switched off', () => {
  const said = execFileSync(process.execPath, ['-p', 'JSON.stringify(process.env)'], {
    encoding: 'utf8'
  })
  expect(JSON.parse(said)).toMatchObject(REPORTS_OFF)
  expect(REPORTS_OFF.ORT_DISABLE_TELEMETRY).toBe('1')
})
