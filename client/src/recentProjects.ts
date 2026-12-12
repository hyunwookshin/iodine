export function readRecentProjects(): string[] {
  try {
    const paths: unknown = JSON.parse(localStorage.getItem('iodine.recentProjects') ?? '[]');
    if (Array.isArray(paths)) return paths.filter(p => typeof p === 'string' && p).slice(0, 5);
  } catch { /* Storage may be unavailable or invalid. */ }
  return [];
}
