module.exports = {
  name: 'warn',
  type: 'on',
  handle: w => {
    const msg = typeof w === 'string' ? w : (w instanceof Error ? w.message : String(w ?? ''))
    if (msg.includes('Invalid session')) return
    // Discord internal "server-hub" channel (type 20) not yet in curtisf/eris; safely falls back to GuildChannel.
    if (msg.includes('Unknown guild channel type: 20')) return
    global.logger.warn(`[ERIS] - ${w}`)
  }
}
