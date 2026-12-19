/** Only literal RFC 1918 addresses can be used for LAN management. */
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'

export function isLanAddress(address: string): boolean {
  return isIPv4(address) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)
}

/** Skip known virtual interfaces during discovery. An explicit choice still has to belong to this host. */
export function selectLanAddress(requested?: string, interfaces = networkInterfaces()): string {
  const candidates = new Set<string>()
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const { address, internal } of entries ?? []) {
      if (internal || !isLanAddress(address)) continue
      if (requested === address) return address
      if (!/^(?:vEthernet|docker|br-|veth|virbr|vmnet|vbox|wg\d|tun\d|tap\d)|virtual|vpn|wsl|hyper-v|tailscale|zerotier|mihomo|wireguard|vmware/i.test(name)) {
        candidates.add(address)
      }
    }
  }
  if (requested !== undefined) throw new Error('Specify a private IPv4 address assigned to a local network interface.')
  const addresses = [...candidates]
  if (addresses.length !== 1) throw new Error(`Select a LAN IP with -BindAddress (Linux: --bind-address). Candidates: ${addresses.join(', ') || 'none'}`)
  return addresses[0]!
}
