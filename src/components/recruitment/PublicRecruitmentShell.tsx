import React from 'react';
import { Link } from 'react-router-dom';
import { BrandLogo } from '../brand/BrandLogo';

/**
 * Habillage commun des liens envoyés par email (invitation, mot de passe).
 *
 * Ces pages sont PUBLIQUES : elles ne montent ni la sidebar ni la garde de
 * session, et ne doivent jamais laisser croire qu'un compte existe déjà.
 */
export function PublicRecruitmentShell({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative flex min-h-screen flex-col items-center justify-center overflow-hidden bg-background px-4 py-10">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-0 opacity-70"
        style={{
          backgroundImage:
            'linear-gradient(hsl(var(--border) / 0.55) 1px, transparent 1px),' +
            'linear-gradient(90deg, hsl(var(--border) / 0.55) 1px, transparent 1px)',
          backgroundSize: '48px 48px',
          maskImage: 'radial-gradient(ellipse 70% 62% at 50% 38%, black, transparent 76%)',
        }}
      />
      <div className="relative w-full max-w-[460px]">
        <div className="mb-5 flex justify-center">
          <BrandLogo variant="full" className="h-9 max-w-[240px]" />
        </div>
        <div className="rounded-lg border border-border bg-card p-6">{children}</div>
        <p className="mt-4 text-center text-[11px] leading-relaxed text-muted-foreground">
          Accès sur invitation. Contactez votre administrateur.
        </p>
      </div>
    </div>
  );
}

export function PublicRecruitmentError({
  title,
  message,
  children,
}: {
  title: string;
  message: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="space-y-3 text-center">
      <h1 className="font-display text-xl font-semibold tracking-[-0.03em]">{title}</h1>
      <p className="text-sm text-muted-foreground">{message}</p>
      {children}
      <Link
        to="/login"
        className="inline-flex text-sm font-medium text-primary underline-offset-4 hover:underline"
      >
        Retour à la connexion
      </Link>
    </div>
  );
}

export function PublicRecruitmentLoading() {
  return (
    <PublicRecruitmentShell>
      <div className="py-10 text-center text-sm text-muted-foreground">
        Vérification du lien…
      </div>
    </PublicRecruitmentShell>
  );
}
