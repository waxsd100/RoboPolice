const { styleText } = require('node:util')

module.exports = {
  startup: (...info) => console.log(`${new Date().toUTCString()} ${styleText(['bold', 'whiteBright', 'bgBlue'], 'STARTUP')} `, ...info),
  fatal: (...info) => {
    console.log(`${new Date().toUTCString()} ${styleText(['bold', 'white', 'bgRed'], 'FATAL')}: `, ...info)
    process.exit(1)
  },
  error: (...info) => {
    console.log(`${new Date().toUTCString()} ${styleText(['bold', 'red'], 'ERROR')}: `, ...info)
  },
  warn: (...info) => console.log(`${new Date().toUTCString()} ${styleText(['bold', 'yellow'], 'WARN')}: `, ...info),
  info: (...info) => console.log(`${new Date().toUTCString()} ${styleText(['bold', 'blue'], 'INFO')}: `, ...info.map(m => styleText('white', String(m)))),
  debug: (...info) => console.log(`${new Date().toUTCString()} ${styleText('bgGreen', 'DEBUG')}: `, ...info.map(m => styleText(['black', 'bgWhite'], String(m))))
}
