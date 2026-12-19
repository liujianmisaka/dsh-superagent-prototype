// Both launchers use the same address policy as the management server.
import { selectLanAddress } from '../src/lan.ts'

try {
  console.log(selectLanAddress(process.argv[2]))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
