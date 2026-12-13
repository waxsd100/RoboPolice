const cluster = require('cluster')
let reconnects = 0

if (global._robopoliceDisconnectTimer) clearInterval(global._robopoliceDisconnectTimer)
global._robopoliceDisconnectTimer = setInterval(() => {
  reconnects = 0 // Reset reconnect loop counter
}, 120000)
global._robopoliceDisconnectTimer.unref?.()

module.exports = {
  name: 'disconnect',
  type: 'on',
  handle: () => {
    reconnects++
    global.logger.error(`Worker instance hosting ${cluster.worker?.rangeForShard} on id ${cluster.worker?.id} disconnected from the gateway. ${reconnects} out of 20.`)
    if (reconnects >= 20) {
      global.bot.disconnect({ reconnect: true }) // Disconnect the bot but don't destroy member caches
    }
  }
}
