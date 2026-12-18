import type { SocialPlatform } from '../api/types';

export const SOCIAL_PLATFORM_LABELS: Record<SocialPlatform, string> = {
  twitter: 'X',
  linkedin: 'LinkedIn',
  instagram: 'Instagram',
  bluesky: 'Bluesky',
};

// The platforms a campaign social post can be on, in the order selects show them.
export const SOCIAL_PLATFORMS = Object.keys(SOCIAL_PLATFORM_LABELS) as SocialPlatform[];

// What to call a social post: its own title, else its platform.
export function socialPostLabel(post: { title: string | null; platform: SocialPlatform | null }): string {
  return post.title ?? (post.platform ? SOCIAL_PLATFORM_LABELS[post.platform] : 'Social post');
}

// The campaign platform for a platform Compose writes for, where there is one.
// Compose knows more platforms than a campaign tracks engagement on.
export function campaignPlatformFor(composePlatform: string): SocialPlatform | undefined {
  if (composePlatform === 'x') return 'twitter';
  return (SOCIAL_PLATFORMS as string[]).includes(composePlatform) ? (composePlatform as SocialPlatform) : undefined;
}

// Reads the platform from a post URL the same way the API does, so a form
// can tell before sending whether it has to ask.
export function inferSocialPlatform(url: string): SocialPlatform | undefined {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return undefined;
  }
  if (host === 'twitter.com' || host === 'x.com' || host.endsWith('.twitter.com')) return 'twitter';
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin';
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram';
  if (host === 'bsky.app' || host.endsWith('.bsky.app')) return 'bluesky';
  return undefined;
}
