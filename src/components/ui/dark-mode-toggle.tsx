import React, { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { Button } from './button';

export function DarkModeToggle() {
  // Dark is the default appearance; light stays available but opt-in.
  const [dark, setDark] = useState(() => {
    return localStorage.getItem('crm_theme') !== 'light';
  });

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', dark);
    root.classList.toggle('light', !dark);
    root.style.colorScheme = dark ? 'dark' : 'light';
    localStorage.setItem('crm_theme', dark ? 'dark' : 'light');
  }, [dark]);

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={() => setDark(!dark)}
      title={dark ? 'Mode clair' : 'Mode sombre'}
      aria-label={dark ? 'Activer le mode clair' : 'Activer le mode sombre'}
      aria-pressed={dark}
    >
      {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </Button>
  );
}
