const serverTagGuard = require('../modules/serverTagGuard')
const securityShield = require('../modules/securityShield')

module.exports = {
  name: 'rawWS',
  type: 'on',
  handle: async packet => {
    await serverTagGuard.onRawPacket(packet).catch(e => {
      global.logger?.warn?.(`[TAG-GUARD]: rawWS handler failed: ${e.message}`)
    })
    await securityShield.onRawPacket(packet).catch(e => {
      global.logger?.warn?.(`[SHIELD]: rawWS handler failed: ${e.message}`)
    })
  }
}
