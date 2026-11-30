/**
 * Hardware-bound Machine ID generator for PharmacyPOS (Electron main/preload).
 *
 * Combines real physical hardware identifiers:
 *  - Windows Registry MachineGuid (HKLM\SOFTWARE\Microsoft\Cryptography)
 *  - Motherboard / BIOS UUID (wmic csproduct get uuid)
 *  - Physical network adapter MAC addresses (ignoring VM/VPN/virtual adapters)
 *  - Fallback OS hostname + arch
 */
const crypto = require('node:crypto');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const VIRTUAL_ADAPTER_PATTERNS = [
  'vmware', 'virtualbox', 'vbox', 'hyper-v', 'vethernet',
  'loopback', 'bluetooth', 'tap', 'tun', 'wsl', 'docker',
  'vpn', 'tailscale', 'zerotier'
];

function extractPhysicalMacs(interfaces) {
  if (!interfaces || typeof interfaces !== 'object') return [];
  const macs = new Set();
  for (const [name, addrs] of Object.entries(interfaces)) {
    const lower = String(name || '').toLowerCase();
    if (VIRTUAL_ADAPTER_PATTERNS.some((p) => lower.includes(p))) continue;
    if (!Array.isArray(addrs)) continue;
    for (const addr of addrs) {
      if (!addr || addr.internal) continue;
      const clean = String(addr.mac || '').trim().toUpperCase().replace(/[^0-9A-F]/g, '');
      if (clean.length === 12 && clean !== '000000000000' && clean !== 'FFFFFFFFFFFF') {
        macs.add(clean);
      }
    }
  }
  return Array.from(macs).sort();
}

function readWindowsMachineGuid() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
      { encoding: 'utf8', windowsHide: true, timeout: 2500 }
    );
    const m = /MachineGuid\s+REG_SZ\s+([a-zA-Z0-9-]+)/i.exec(out || '');
    return m && m[1] ? m[1].trim() : '';
  } catch (_) {
    return '';
  }
}

function readBoardUuid() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'wmic',
      ['csproduct', 'get', 'uuid'],
      { encoding: 'utf8', windowsHide: true, timeout: 2500 }
    );
    const lines = String(out || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && l.toUpperCase() !== 'UUID');
    const uuid = lines[0] || '';
    if (!uuid || /^0+$/.test(uuid.replace(/-/g, '')) || /^F+$/i.test(uuid.replace(/-/g, ''))) {
      return '';
    }
    return uuid;
  } catch (_) {
    return '';
  }
}

function computeHardwareMachineId({ machineGuid = '', boardUuid = '', interfaces = null, fallbackSeed = '' } = {}) {
  const macs = extractPhysicalMacs(interfaces);
  const parts = [
    String(machineGuid || '').trim().toUpperCase(),
    String(boardUuid || '').trim().toUpperCase(),
    macs.join(',')
  ].filter(Boolean);

  const seed = parts.length > 0
    ? parts.join('|')
    : (fallbackSeed || `${os.hostname()}|${os.platform()}|${os.arch()}`);

  const digest = crypto
    .createHash('sha256')
    .update(`PHARMACYPOS-HW-V2:${seed}`, 'utf8')
    .digest('hex')
    .toUpperCase();

  return `EGYP-${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}`;
}

let cachedId = '';
function getHardwareMachineId() {
  if (cachedId) return cachedId;
  cachedId = computeHardwareMachineId({
    machineGuid: readWindowsMachineGuid(),
    boardUuid: readBoardUuid(),
    interfaces: os.networkInterfaces(),
    fallbackSeed: `${os.hostname()}|${os.platform()}|${os.arch()}`
  });
  return cachedId;
}

module.exports = {
  extractPhysicalMacs,
  computeHardwareMachineId,
  getHardwareMachineId
};
