import React, { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Sidebar } from './Sidebar';
import { Header } from './Header';
import { SessionWarning } from '../SessionWarning';
import { BriefBanner } from '../collab/BriefBanner';

export function Layout({ children }: { children: React.ReactNode }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Desktop-only preference (icon rail vs full sidebar), shared by the Header
  // toggle, the Sidebar width and this content offset.
  const [collapsed, setCollapsed] = useState(
    () => localStorage.getItem('crm_sidebar_collapsed') === '1',
  );

  useEffect(() => {
    localStorage.setItem('crm_sidebar_collapsed', collapsed ? '1' : '0');
  }, [collapsed]);

  const location = useLocation();
  const reduce = useReducedMotion();

  return (
    <div className="min-h-screen bg-background">
      <Sidebar
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        collapsed={collapsed}
      />
      <div className={collapsed ? 'lg:pl-[4.5rem]' : 'lg:pl-64'}>
        <Header
          onMenuClick={() => setSidebarOpen((prev) => !prev)}
          onToggleCollapse={() => setCollapsed((prev) => !prev)}
          collapsed={collapsed}
        />
        {/* Briefs 2.0 — bannière globale, alimentée par le flux partagé. */}
        <BriefBanner />
        <main className="p-6">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={location.pathname}
              initial={reduce ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reduce ? undefined : { opacity: 0, y: -8 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            >
              {children}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
      <SessionWarning />
    </div>
  );
}
