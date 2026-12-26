export function repositorySlug(input: string): string | null {
  const match = input
    .trim()
    .match(
      /^(?:(?:https:\/\/(?:www\.)?github\.com\/|git@github\.com:))?([a-z0-9._-]+)\/([a-z0-9._-]+)\/?$/i,
    );
  if (!match) return null;
  const owner = match[1];
  const repo = match[2].replace(/\.git$/i, "");
  const slug = owner + "/" + repo;
  if (
    slug.length > 150 ||
    [owner, repo].some((part) => !part || /^\.+$/.test(part))
  )
    return null;
  return slug;
}
