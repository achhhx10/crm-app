import React, { useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Sidebar } from './Sidebar';
import { Header } from './Header';
import { MobileTabBar } from './MobileTabBar';
import { useAuth } from '../../lib/auth';
import { OnboardingProvider } from '../onboarding/OnboardingProvider';
import { cn } from '../../lib/utils';
import { SessionWarning } from '../SessionWarning';
import { BriefBanner } from '../collab/BriefBanner';
import { CommandPalette, useCommandPaletteShortcut } from '../search/CommandPalette';
import { RATE_LIMITED_EVENT, rateLimitState, type RateLimitState } from '../../lib/api';
import { PageCardEntrance } from '../../hooks/useCardEntrance';

/**
 * Bandeau global de quota (429).
 *
 * Un 429 n'est pas une erreur d'écran : c'est le serveur qui demande à TOUTE
 * l'application de se taire un instant. Les pollings sont déjà suspendus par
 * `request()` (aucune requête ne part pendant la fenêtre) ; ce bandeau rend la
 * pause LISIBLE, avec un compte à rebours, et disparaît tout seul.
 */
export function RateLimitBannerView({ secondsLeft }: { secondsLeft: number }) {
  if (secondsLeft <= 0) return null;
  return (
    <div
      data-testid="rate-limit-banner"
      role="status"
      aria-live="polite"
      className="border-b border-warning/40 bg-warning/10 px-4 py-2 text-sm font-medium text-warning sm:px-6"
    >
      Trop de requêtes — réessai dans {secondsLeft} s
    </div>
  );
}

/**
 * Compte à rebours alimenté par l'événement `crm:rate-limited`.
 *
 * Le minuteur ne tourne QUE pendant une fenêtre active : inutile de réveiller
 * React chaque seconde sur une application au repos.
 */
export function RateLimitBanner() {
  const [until, setUntil] = useState<number>(() => rateLimitState()?.until ?? 0);
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    const onRateLimited = (event: Event) => {
      const detail = (event as CustomEvent<RateLimitState>).detail;
      setUntil(typeof detail?.until === 'number' ? detail.until : Date.now() + 1_000);
      setNow(Date.now());
    };

    window.addEventListener(RATE_LIMITED_EVENT, onRateLimited);
    return () => window.removeEventListener(RATE_LIMITED_EVENT, onRateLimited);
  }, []);

  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = window.setInterval(() => {
      const at = Date.now();
      setNow(at);
      if (at >= until) window.clearInterval(timer);
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [until]);

  const secondsLeft = until > now ? Math.ceil((until - now) / 1_000) : 0;
  return <RateLimitBannerView secondsLeft={secondsLeft} />;
}

export function Layout({ children }: { children: React.ReactNode }) {
  // La barre mobile est un outil de PROSPECTION : agent et manager (qui tient
  // désormais un portefeuille personnel) la voient ; l'admin garde le tiroir.
  const { canAccessAgent, canAccessManager } = useAuth();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Desktop-only preference (icon rail vs full sidebar), shared by the Header
  // toggle, the Sidebar width and this content offset.
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem('crm_sidebar_collapsed') === '1',
  );

  useEffect(() => {
    localStorage.setItem('crm_sidebar_collapsed', collapsed ? '1' : '0');
  }, [collapsed]);

  // Recherche globale : l'état vit ici pour que l'en-tête (bouton) et le
  // raccourci clavier (⌘K / Ctrl+K / « / ») ouvrent la MÊME palette.
  const [searchOpen, setSearchOpen] = useState(false);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  useCommandPaletteShortcut(openSearch);

  const location = useLocation();
  const reduce = useReducedMotion();

  return (
    <OnboardingProvider>
    <div className="min-h-screen bg-background">
      <Sidebar
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        collapsed={collapsed}
      />
      <div data-app-content className={collapsed ? 'lg:pl-[4.5rem]' : 'lg:pl-[15.5rem]'}>
        <Header
          onMenuClick={() => setSidebarOpen((prev) => !prev)}
          onToggleCollapse={() => setCollapsed((prev) => !prev)}
          collapsed={collapsed}
          sidebarOpen={sidebarOpen}
          onSearch={openSearch}
        />
        {/* Quota serveur (429) — au-dessus de tout le reste, y compris les briefs. */}
        <RateLimitBanner />
        {/* Briefs 2.0 — bannière globale, alimentée par le flux partagé. */}
        <BriefBanner />
        <main
          className={cn(
            // La gouttière vient de `--page-gutter` (DS-1) : elle suit la
            // densité choisie au lieu d'une échelle de padding codée en dur.
            'p-gutter',
            // La barre fixe ne doit jamais recouvrir la fin du contenu sur
            // téléphone ; la gouttière reprend la main dès `md`.
            (canAccessAgent || canAccessManager) && 'pb-[calc(5rem+env(safe-area-inset-bottom))] md:pb-gutter',
          )}
        >
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={location.pathname}
              initial={reduce ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? undefined : { opacity: 0, y: -6 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            >
              <PageCardEntrance>{children}</PageCardEntrance>
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
      <CommandPalette open={searchOpen} onClose={closeSearch} />
      <SessionWarning />
      {/* Un seul rendu, gardé par le rôle canonique : admin ne voit jamais la
          barre ; agent ET manager la partagent (4 destinations communes). */}
      {(canAccessAgent || canAccessManager) && <MobileTabBar />}
    </div>
    </OnboardingProvider>
  );
}
