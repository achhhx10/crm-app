import React from 'react';
import { cn } from '../../lib/utils';

type BrandVariant = 'full' | 'mark' | 'star';

const SOURCES: Record<Exclude<BrandVariant, 'full'>, string> = {
  mark: '/brand/aigency-mark.svg',
  star: '/brand/aigency-star.svg',
};

/**
 * Logo Aigency.
 *
 * Le wordmark du fichier source est blanc : il est illisible sur le thème
 * clair. Deux fichiers sont donc servis et le thème choisit le bon, sans
 * dupliquer le composant ni l'animation. `mark` (la courbe + l'étoile) et
 * `star` (l'étoile seule, pour les favicons et les espaces très étroits) sont
 * indépendants du thème.
 */
export function BrandLogo({
  variant = 'full',
  className,
  alt = 'Aigency',
}: {
  variant?: BrandVariant;
  className?: string;
  alt?: string;
}) {
  if (variant !== 'full') {
    return (
      <img
        src={SOURCES[variant]}
        alt={alt}
        className={cn('block h-auto w-auto', className)}
        draggable={false}
      />
    );
  }

  return (
    <>
      <img
        src="/brand/aigency-logo-anime.svg"
        alt={alt}
        className={cn('hidden h-auto w-auto dark:block', className)}
        draggable={false}
      />
      <img
        src="/brand/aigency-logo-anime-light.svg"
        alt=""
        aria-hidden="true"
        className={cn('block h-auto w-auto dark:hidden', className)}
        draggable={false}
      />
    </>
  );
}
