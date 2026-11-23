import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialStore, maskApiKey } from '../src/index.js'

describe('CredentialStore', () => {
  it('saves, masks, resolves priority, and deletes API keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'openharness-cred-'))
    const prevEnv = process.env['DEEPSEEK_API_KEY']
    try {
      process.env['DEEPSEEK_API_KEY'] = 'env-ds-secret-9999'
      const store = new CredentialStore(join(dir, 'credentials.json'))

      // Falls back to env when not saved
      expect(store.resolve('deepseek')).toBe('env-ds-secret-9999')
      expect(store.listStatus().find(s => s.provider === 'deepseek')).toEqual({
        provider: 'deepseek',
        configured: true,
        source: 'env',
        masked: 'env-...9999',
      })

      // Saved key takes precedence over env
      store.set('deepseek', 'sk-saved-12345678')
      expect(store.resolve('deepseek')).toBe('sk-saved-12345678')
      expect(store.listStatus().find(s => s.provider === 'deepseek')).toEqual({
        provider: 'deepseek',
        configured: true,
        source: 'saved',
        masked: maskApiKey('sk-saved-12345678'),
      })

      // Inline key takes precedence over saved
      expect(store.resolve('deepseek', 'sk-inline-0000')).toBe('sk-inline-0000')

      // Delete reverts to env
      store.delete('deepseek')
      expect(store.resolve('deepseek')).toBe('env-ds-secret-9999')
    } finally {
      if (prevEnv === undefined) delete process.env['DEEPSEEK_API_KEY']
      else process.env['DEEPSEEK_API_KEY'] = prevEnv
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
