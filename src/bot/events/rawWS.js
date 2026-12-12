const serverTagGuard = require('../modules/serverTagGuard')

module.exports = {
  name: 'rawWS',
  type: 'on',
  handle: async packet => {
    await serverTagGuard.onRawPacket(packet).catch(e => {
      global.logger?.warn?.(`[TAG-GUARD]: rawWS handler failed: ${e.message}`)
    })
  }
}
