// Safely resolves channel permissions for an Eris member object or user ID without throwing
// on partial channels or uncached members.
function safePermissionsOf (channel, memberOrId) {
  if (!channel || typeof channel.permissionsOf !== 'function' || !memberOrId) return null
  const id = typeof memberOrId === 'string'
    ? memberOrId
    : (memberOrId.user?.id || memberOrId.id)
  if (id) {
    try {
      const perms = channel.permissionsOf(id)
      if (perms) return perms
    } catch (_) {}
  }
  try {
    return channel.permissionsOf(memberOrId) || null
  } catch (_) {
    return null
  }
}

module.exports = { safePermissionsOf }
