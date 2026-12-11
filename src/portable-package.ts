import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'

export interface PortablePackage<T = unknown> {
  version: 1
  createdAt: number
  projects: { projectId: string; name: string; remote?: string; generalAcrossTasks?: string[]; statements?: Record<string, string>; data: T }[]
}

export const MAX_PACKAGE_BYTES = 16 * 1024 * 1024
export const MAX_PACKAGE_PROJECTS = 256
const magic = Buffer.from('BONDPAK', 'ascii')
const prefix = Buffer.concat([magic, Buffer.from([1])])
const saltSize = 16, nonceSize = 12, tagSize = 16
const nonceOffset = prefix.length + saltSize
const headerSize = nonceOffset + nonceSize

export function validatePortablePackage(value: unknown): asserts value is PortablePackage {
  if (!value || typeof value !== 'object') throw Error('invalid_backup_file')
  const { version, createdAt, projects } = value as Partial<PortablePackage>
  if (version !== 1) throw Error('unsupported_backup_version')
  if (!Number.isSafeInteger(createdAt) || createdAt! < 0 || createdAt! > 8.64e15 ||
    !Array.isArray(projects) || !projects.length || projects.length > MAX_PACKAGE_PROJECTS)
    throw Error('invalid_backup_file')
  const ids = new Set<string>()
  for (const p of projects) {
    if (!p || typeof p !== 'object' || typeof p.projectId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(p.projectId) || ids.has(p.projectId) ||
      typeof p.name !== 'string' || !p.name.trim() || p.name.length > 255 || /[\u0000-\u001f\u007f]/u.test(p.name) ||
      (p.remote !== undefined && (typeof p.remote !== 'string' || !/^[a-f0-9]{64}$/u.test(p.remote))) ||
      !p.data || typeof p.data !== 'object' || Array.isArray(p.data))
      throw Error('invalid_backup_file')
    ids.add(p.projectId)
  }
}

// Version 1 fixes every work factor. Incoming files cannot request more CPU or memory.
// Limiting parallel KDFs also bounds aggregate native allocations across concurrent UI sessions.
let activeDerivations = 0
async function derive(password: string, salt: Buffer) {
  if (typeof password !== 'string' || password.length > 1024 ||
    password.trim().length < 8 || Buffer.byteLength(password) > 1024) throw Error('invalid_backup_password')
  if (activeDerivations >= 2) throw Error('backup_busy')
  activeDerivations++
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 },
        (err, key) => err ? reject(err) : resolve(key))
    })
  } finally {
    activeDerivations--
  }
}

// Layout: signature + format byte + salt + nonce | ciphertext | GCM tag.
// The cleartext header is authenticated alongside the encrypted project manifest.
export async function encryptPortablePackage(pkg: PortablePackage, password: string): Promise<Buffer> {
  validatePortablePackage(pkg)
  const json = JSON.stringify(pkg)
  if (Buffer.byteLength(json) > MAX_PACKAGE_BYTES - headerSize - tagSize) throw Error('backup_too_large')
  const salt = randomBytes(saltSize)
  const nonce = randomBytes(nonceSize)
  const header = Buffer.concat([prefix, salt, nonce])
  const key = await derive(password, salt)
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: tagSize })
    cipher.setAAD(header)
    return Buffer.concat([header, cipher.update(json, 'utf8'), cipher.final(), cipher.getAuthTag()])
  } finally {
    key.fill(0)
  }
}

export async function decryptPortablePackage(input: Uint8Array, password: string): Promise<PortablePackage> {
  if (!(input instanceof Uint8Array)) throw Error('invalid_backup_file')
  if (input.byteLength > MAX_PACKAGE_BYTES) throw Error('backup_too_large')
  if (input.byteLength <= headerSize + tagSize) throw Error('invalid_backup_file')
  const bytes = Buffer.from(input)
  if (!bytes.subarray(0, magic.length).equals(magic)) throw Error('invalid_backup_file')
  if (bytes[magic.length] !== 1) throw Error('unsupported_backup_version')
  const key = await derive(password, bytes.subarray(prefix.length, nonceOffset))
  let plain: Buffer
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(nonceOffset, headerSize), { authTagLength: tagSize })
    decipher.setAAD(bytes.subarray(0, headerSize))
    decipher.setAuthTag(bytes.subarray(-tagSize))
    plain = Buffer.concat([decipher.update(bytes.subarray(headerSize, -tagSize)), decipher.final()])
  } catch {
    throw Error('backup_auth_failed')
  } finally {
    key.fill(0)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain))
  } catch {
    throw Error('invalid_backup_file')
  } finally {
    plain.fill(0)
  }
  validatePortablePackage(parsed)
  return parsed
}
