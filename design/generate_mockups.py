#!/usr/bin/env python3
"""Génère les 15 planches (3 directions × 5 écrans) à partir d'un contenu unique.

Le HTML est identique pour les trois directions ; seules la feuille de thème
et la feuille screens.css changent. C'est volontaire : la comparaison porte
sur la direction artistique, pas sur le contenu.
"""
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MOCKUPS = ROOT / "mockups"

ICONS = {
    "menu": '<path d="M4 7h16M4 12h16M4 17h16"/>',
    "grid": '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    "phone": '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.3 1.8.6 2.7a2 2 0 0 1-.5 2.1L8 9.7a16 16 0 0 0 6.3 6.3l1.2-1.2a2 2 0 0 1 2.1-.5c.9.3 1.8.5 2.7.6a2 2 0 0 1 1.7 2Z"/>',
    "clock": '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    "users": '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9"/><path d="M16 3.1a4 4 0 0 1 0 7.8"/>',
    "briefcase": '<rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M3 12h18"/>',
    "graduation": '<path d="m2 9 10-5 10 5-10 5L2 9Z"/><path d="M6 11.5V17c3 2 9 2 12 0v-5.5"/><path d="M22 9v6"/>',
    "chat": '<path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v8Z"/>',
    "chart": '<path d="M4 20V10M10 20V4M16 20v-7M2 20h20"/>',
    "eye": '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
    "shield": '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/><path d="m9 12 2 2 4-4"/>',
    "upload": '<path d="M12 16V3"/><path d="m7 8 5-5 5 5"/><path d="M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
    "target": '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
    "file": '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h5"/>',
    "tag": '<path d="M20 13 13 20a2 2 0 0 1-2.8 0L3 12.8V3h9.8L20 10.2a2 2 0 0 1 0 2.8Z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
    "box": '<path d="m21 8-9-5-9 5 9 5 9-5Z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/>',
    "search": '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    "bell": '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/>',
    "plus": '<path d="M12 5v14M5 12h14"/>',
    "filter": '<path d="M3 5h18l-7 8v6l-4 2v-8L3 5Z"/>',
    "arrow-right": '<path d="M5 12h14M13 6l6 6-6 6"/>',
    "arrow-left": '<path d="M19 12H5M11 18l-6-6 6-6"/>',
    "more": '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    "check": '<path d="m5 12 4 4L19 6"/>',
    "mail": '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>',
    "lock": '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    "calendar": '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/>',
    "alert": '<path d="M12 9v4"/><path d="M12 17h.01"/><path d="M10.3 3.6 2.5 17a2 2 0 0 0 1.7 3h15.6a2 2 0 0 0 1.7-3L13.7 3.6a2 2 0 0 0-3.4 0Z"/>',
    "download": '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M4 19h16"/>',
    "spark": '<path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z"/>',
    "user": '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    "settings": '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2.8 2.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21h-4v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L4.2 17l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H3v-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6V3h4v.1a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.1v4H21a1.7 1.7 0 0 0-1.6 1Z"/>',
    "chevron-down": '<path d="m6 9 6 6 6-6"/>',
    "x": '<path d="M6 6l12 12M18 6 6 18"/>',
}


def icon(name: str, cls: str = "icon") -> str:
    return f'<svg class="{cls}" aria-hidden="true"><use href="#i-{name}"/></svg>'


def sprite() -> str:
    symbols = "".join(
        f'<symbol id="i-{name}" viewBox="0 0 24 24">{path}</symbol>'
        for name, path in ICONS.items()
    )
    return f'<svg xmlns="http://www.w3.org/2000/svg" style="display:none" aria-hidden="true">{symbols}</svg>'


def head(title: str, direction: str) -> str:
    return f"""<!doctype html>
<html lang="fr" data-theme="{direction}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{title} · Prospection</title>
  <meta name="description" content="Maquette statique de la refonte CRM Prospection — direction {direction.upper()}.">
  <link rel="stylesheet" href="../base.css">
  <link rel="stylesheet" href="../theme-{direction}.css">
  <link rel="stylesheet" href="screens.css">
  <link rel="stylesheet" href="layout.css">
</head>"""


def sidebar(active: str, role: str) -> str:
    if role == "admin":
        user_name, user_meta, initials = "Camille Roux", "Admin · Genève", "CR"
        sections = [
            ("Pilotage", [
                ("today.html", "Ma journée", "grid", ""),
                ("pilotage.html", "Pilotage", "chart", ""),
                ("#", "Supervision", "eye", ""),
                ("#", "Conformité", "shield", ""),
            ]),
            ("Opérations", [
                ("contacts.html", "Prospects", "users", ""),
                ("#", "Import", "upload", ""),
                ("#", "Affaires", "briefcase", ""),
                ("#", "Campagnes", "target", ""),
                ("#", "Argumentaires", "file", ""),
                ("#", "Catalogue", "tag", ""),
                ("#", "Production", "box", ""),
            ]),
            ("Organisation", [
                ("#", "Équipe", "users", ""),
                ("#", "Formation", "graduation", ""),
                ("#", "Messagerie", "chat", ""),
            ]),
        ]
    else:
        user_name, user_meta, initials = "Aurélie Blindaeur", "Agent · Genève", "AB"
        sections = [
            ("Agir", [
                ("today.html", "Ma journée", "grid", "3"),
                ("phoning.html", "Mon poste", "phone", ""),
                ("#", "Relances & suivi", "clock", ""),
            ]),
            ("Vendre", [
                ("contacts.html", "Mes prospects", "users", ""),
                ("#", "Affaires", "briefcase", ""),
            ]),
            ("Apprendre", [
                ("#", "Formation", "graduation", "N1"),
            ]),
            ("Équipe", [
                ("#", "Messagerie", "chat", ""),
            ]),
        ]

    nav = []
    for section, links in sections:
        nav.append(f'<div class="sidebar-section">{section}</div>')
        for href, label, ico, badge in links:
            is_active = label == active
            badge_html = ""
            if badge:
                badge_cls = "badge--success" if badge == "N1" else "badge--accent"
                badge_html = f'<span class="badge {badge_cls}">{badge}</span>'
            aria = ' aria-current="page"' if is_active else ""
            nav.append(
                f'<a class="sidebar-link{" is-active" if is_active else ""}" href="{href}"{aria}>'
                f'{icon(ico)}<span>{label}</span>{badge_html}</a>'
            )
    # L'admin a 14 entrées : le pied de sidebar serait coupé sous 900 px.
    # L'identité est déjà portée par l'avatar de la topbar.
    footer = "" if role == "admin" else f"""  <div class="sidebar-footer">
    <div class="row"><span class="avatar avatar--sm avatar--accent">{initials}</span><div><strong>{user_name}</strong><br><span class="muted">{user_meta}</span></div></div>
  </div>"""
    return f"""<aside class="sidebar" id="sidebar">
  <div class="sidebar-brand">
    <span class="brand-mark" aria-hidden="true">P</span>
    <span class="brand-text"><span class="brand-name">Prospection</span><span class="brand-sub">CRM</span></span>
  </div>
  <nav class="sidebar-nav" aria-label="Navigation principale">
    {''.join(nav)}
  </nav>
{footer}
</aside>"""


def shell(active: str, role: str, crumb: str, content: str) -> str:
    initials = "CR" if role == "admin" else "AB"
    return f"""<body>
{sprite()}
<a class="skip-link" href="#main">Aller au contenu</a>
<div class="app">
  {sidebar(active, role)}
  <div class="main">
    <header class="topbar">
      <button class="icon-btn nav-toggle" type="button" aria-label="Ouvrir le menu">{icon('menu')}</button>
      <div class="topbar-crumbs"><span>{crumb.split(' / ')[0]}</span><span class="crumb-sep">/</span><strong>{crumb.split(' / ')[-1]}</strong></div>
      <div class="topbar-actions">
        <button class="btn btn--secondary btn--sm topbar-search" type="button">{icon('search')}<span>Rechercher</span><span class="badge badge--outline">⌘K</span></button>
        <button class="icon-btn" type="button" aria-label="Notifications">{icon('bell')}<span class="status-dot status-dot--danger"></span></button>
        <span class="avatar avatar--sm avatar--accent" aria-hidden="true">{initials}</span>
      </div>
    </header>
    <main class="content" id="main">
{content}
    </main>
  </div>
</div>
</body>
</html>"""


def page_header(eyebrow: str, title: str, subtitle: str, actions: str = "") -> str:
    return f"""<div class="page-header">
  <div class="page-heading">
    <span class="page-eyebrow">{eyebrow}</span>
    <h1 class="page-title">{title}</h1>
    <p class="page-subtitle">{subtitle}</p>
  </div>
  {f'<div class="actions">{actions}</div>' if actions else ''}
</div>"""


def kpi(label: str, value: str, meta: str = "", spark: str = "") -> str:
    spark_html = ""
    if spark:
        bars = "".join(f'<span style="--h:{h}%"></span>' for h in spark.split(","))
        spark_html = f'<div class="kpi-spark" aria-hidden="true">{bars}</div>'
    return f"""<div class="kpi">
  <span class="kpi-label">{label}</span>
  <span class="kpi-value">{value}</span>
  <span class="kpi-meta">{meta}</span>
  {spark_html}
</div>"""


def login(direction: str) -> str:
    return f"""{head('Connexion', direction)}
<body class="login-body">
{sprite()}
<main class="login-shell">
  <section class="login-art" aria-label="Prospection">
    <div class="login-brand">
      <span class="brand-mark" aria-hidden="true">P</span>
      <span class="brand-text"><span class="brand-name">Prospection</span><span class="brand-sub">CRM</span></span>
    </div>
    <div class="login-copy">
      <span class="page-eyebrow">CRM commercial · Genève</span>
      <h1 class="login-title">La prospection,<br><em>sans friction.</em></h1>
      <p class="login-lede">Un seul espace pour appeler, qualifier, signer — et apprendre.</p>
      <div class="login-spark" aria-hidden="true">
        <span style="--h:28%"></span><span style="--h:42%"></span><span style="--h:36%"></span><span style="--h:58%"></span><span style="--h:51%"></span><span style="--h:72%"></span><span style="--h:64%"></span><span style="--h:88%"></span>
      </div>
      <ul class="login-proof">
        <li><span class="proof-num">01</span><span>Pensé pour les équipes commerciales exigeantes.</span></li>
        <li><span class="proof-num">02</span><span>Vos données restent les vôtres.</span></li>
        <li><span class="proof-num">03</span><span>Formation et certification intégrées.</span></li>
      </ul>
    </div>
    <div class="login-footer"><span>Prospection · Genève · 2026</span><span>Maquette design</span></div>
  </section>
  <section class="login-panel">
    <div class="login-card">
      <span class="page-eyebrow">Connexion</span>
      <h2 class="login-card-title">Reprendre la prospection.</h2>
      <p class="muted">Connectez-vous à votre espace de travail.</p>
      <form class="login-form" action="#" method="post">
        <div class="field">
          <label class="label" for="email">Email</label>
          <input class="input" id="email" name="email" type="email" placeholder="vous@entreprise.ch" autocomplete="email">
        </div>
        <div class="field">
          <div class="row row--between"><label class="label" for="password">Mot de passe</label><a class="btn btn--link btn--sm" href="#">Mot de passe oublié ?</a></div>
          <input class="input" id="password" name="password" type="password" placeholder="••••••••" autocomplete="current-password">
        </div>
        <label class="check"><input type="checkbox" checked> <span>Se souvenir de moi</span></label>
        <button class="btn btn--primary btn--block btn--lg" type="submit">Se connecter</button>
        <button class="btn btn--secondary btn--block" type="button">Demander un accès</button>
      </form>
      <p class="hint">Maquette design — données fictives.</p>
    </div>
  </section>
</main>
</body>
</html>"""


def today(direction: str) -> str:
    content = page_header(
        "MA JOURNÉE · DIMANCHE 25 OCTOBRE",
        "Bonjour Aurélie.",
        "Votre prochaine action : rappeler Atelier Lumen. Ensuite, 3 priorités et 12 appels vous attendent.",
        '<a class="btn btn--primary" href="phoning.html">Commencer ma session</a><a class="btn btn--secondary" href="#">Voir mon parcours</a>',
    )
    content += f"""
<div class="today-grid">
  <article class="card today-hero">
    <div class="today-hero-head"><span class="badge badge--accent">Prochaine action</span><span class="mono muted">10:30</span></div>
    <h2 class="today-hero-title">Rappeler Claire Morel — Atelier Lumen</h2>
    <p class="muted">Qualifiée hier · relance prévue aujourd'hui</p>
    <div class="today-contact">
      <span class="avatar" aria-hidden="true">CM</span>
      <div><strong>Claire Morel</strong><br><span class="muted">Atelier Lumen · Lausanne</span></div>
      <span class="mono">+41 22 555 18 40</span>
    </div>
    <div class="actions"><a class="btn btn--primary" href="phoning.html">Appeler maintenant</a><a class="btn btn--ghost" href="#">Reporter à demain</a></div>
  </article>
  <aside class="today-rail">
    <div class="card today-n1">
      <div class="card-body stack stack--sm">
        <div class="row row--between"><span class="page-eyebrow">Parcours N1</span><span class="badge badge--success">4 / 7</span></div>
        <div class="progress"><div class="progress-bar" style="--value:62%"></div></div>
        <p class="muted">62 % du parcours. Prochain module : « Traiter les objections ».</p>
        <a class="btn btn--secondary btn--sm" href="#">Reprendre</a>
      </div>
    </div>
    <div class="card today-brief">
      <div class="card-body stack stack--sm">
        <div class="row row--between"><span class="page-eyebrow">Brief d'équipe</span><span class="mono muted">19.10</span></div>
        <h3 class="card-title">Semaine 43 — priorité PME suisses</h3>
        <p class="muted">Deux offres à pousser, un script à tester.</p>
        <a class="btn btn--ghost btn--sm" href="#">J'ai lu</a>
      </div>
    </div>
  </aside>
</div>

<section class="section">
  <div class="section-head"><h2 class="section-title">Vos 3 priorités</h2><a class="btn btn--link" href="#">Tout voir</a></div>
  <div class="today-priorities">
    <article class="card priority"><div class="priority-top"><span class="badge badge--accent">À faire</span><span class="mono muted">10:30</span></div><h3>Rappeler Atelier Lumen</h3><p class="muted">Claire Morel · fiche qualifiée hier</p><a class="btn btn--ghost btn--sm" href="phoning.html">Ouvrir la fiche {icon('arrow-right')}</a></article>
    <article class="card priority"><div class="priority-top"><span class="badge badge--info">Devis</span><span class="mono muted">14:00</span></div><h3>Envoyer le devis Nordwind Studio</h3><p class="muted">Montant 8 900 € · en attente</p><a class="btn btn--ghost btn--sm" href="#">Préparer le devis {icon('arrow-right')}</a></article>
    <article class="card priority"><div class="priority-top"><span class="badge badge--warning">Relance</span><span class="mono muted">Demain</span></div><h3>Relancer Maison Cadence</h3><p class="muted">Dernier contact il y a 7 jours</p><a class="btn btn--ghost btn--sm" href="#">Programmer la relance {icon('arrow-right')}</a></article>
  </div>
</section>

<div class="grid grid-4 today-kpis">
  {kpi('Appels aujourd’hui', '12', '<span class="delta delta--up">+3 vs hier</span>', '30,42,38,55,48,62,58,74')}
  {kpi('RDV obtenus', '3', 'sur 12 appels', '18,26,22,34,31,40,44,52')}
  {kpi('Affaires en cours', '1', '8 900 € en attente')}
  {kpi('Prospects actifs', '42', 'dans votre portefeuille')}
</div>"""
    return head("Ma journée", direction) + shell("Ma journée", "agent", "Agir / Ma journée", content)


def phoning(direction: str) -> str:
    content = page_header(
        "MON POSTE · SESSION EN COURS",
        "Atelier Lumen",
        "Claire Morel · Qualifiée · Dernier contact hier à 16:42",
        f'<div class="timer"><span class="muted">Appel en cours</span><strong>04:12</strong></div>',
    )
    content += f"""
<div class="phoning-grid">
  <article class="card lead-card">
    <div class="row row--between"><span class="page-eyebrow">Fiche prospect</span><span class="badge badge--success">Qualifié</span></div>
    <div class="lead-phone">+41 22 555 18 40</div>
    <div class="lead-meta">
      <div><span>Contact</span><strong>Claire Morel</strong></div>
      <div><span>Entreprise</span><strong>Atelier Lumen</strong></div>
      <div><span>Ville</span><strong>Lausanne</strong></div>
      <div><span>Propriétaire</span><strong>Aurélie Blindaeur</strong></div>
      <div><span>Dernier contact</span><strong>Hier · 16:42</strong></div>
    </div>
    <div class="lead-note"><strong>Note précédente</strong><br>Intéressée par l'offre PME. Rappeler après 10 h, elle est en rendez-vous le matin.</div>
    <a class="btn btn--secondary btn--sm" href="contacts.html">Voir la fiche complète</a>
  </article>

  <article class="card script-card">
    <div class="row row--between"><span class="page-eyebrow">Script d'appel</span><span class="badge badge--outline">Ouverture · 30 s</span></div>
    <div class="script-steps">
      <div class="script-step"><span class="script-num">1</span><div><h4>Ouvrir</h4><p>« Bonjour Claire, Aurélie de Prospection. Je vous appelle au sujet de votre projet de site. »</p></div></div>
      <div class="script-step"><span class="script-num">2</span><div><h4>Qualifier</h4><p>« Vous m'aviez dit vouloir lancer avant décembre. Est-ce toujours le bon calendrier ? »</p></div></div>
      <div class="script-step"><span class="script-num">3</span><div><h4>Proposer</h4><p>« Je peux vous envoyer une proposition claire aujourd'hui, avec deux options. »</p></div></div>
    </div>
    <blockquote class="script-quote">« Le bon script n'est pas celui qu'on récite. C'est celui qui laisse la place à la réponse. »</blockquote>
    <button class="btn btn--ghost btn--sm" type="button">{icon('file')} Copier le script</button>
  </article>

  <article class="card dispo-card">
    <div class="row row--between"><span class="page-eyebrow">Résultat de l'appel</span><span class="badge badge--danger">Requis</span></div>
    <div class="result-grid" role="group" aria-label="Résultat de l'appel">
      <button class="result-btn is-active" type="button">Intéressé</button>
      <button class="result-btn" type="button">À rappeler</button>
      <button class="result-btn" type="button">Pas décroché</button>
      <button class="result-btn" type="button">Refus</button>
    </div>
    <div class="field"><label class="label" for="next">Prochaine action</label><select class="select" id="next"><option>Envoyer le devis</option><option>Rappeler demain</option><option>Planifier un RDV</option></select></div>
    <div class="field"><label class="label" for="note">Note</label><textarea class="textarea" id="note" rows="3" placeholder="Ce qui compte pour la suite…"></textarea></div>
    <button class="btn btn--primary btn--block" type="button">Enregistrer et suivant {icon('arrow-right')}</button>
  </article>
</div>

<div class="queue-bar">
  <div><strong>8 leads restants</strong><br><span class="muted">File « PME suisses » · 3 qualifiés</span></div>
  <div class="progress"><div class="progress-bar" style="--value:34%"></div></div>
  <div class="actions"><button class="btn btn--secondary btn--sm" type="button">Passer</button><button class="btn btn--ghost btn--sm" type="button">Libérer</button></div>
</div>

<div class="grid grid-3 phoning-kpis">
  {kpi('Appels aujourd’hui', '12', 'objectif 20')}
  {kpi('RDV obtenus', '3', '25 % de conversion')}
  {kpi('Refus', '1', 'à analyser')}
</div>"""
    return head("Mon poste", direction) + shell("Mon poste", "agent", "Agir / Mon poste", content)


def contacts(direction: str) -> str:
    content = page_header(
        "PROSPECTS · 1 248 FICHES",
        "Prospects",
        "Votre portefeuille, filtré pour l'action du jour.",
        f'<a class="btn btn--primary" href="#">{icon("plus")} Ajouter un prospect</a>',
    )
    content += f"""
<div class="contacts-toolbar">
  <div class="search-box">{icon('search')}<input class="input" type="search" placeholder="Rechercher un nom, une ville, un téléphone…" aria-label="Rechercher un prospect"></div>
  <div class="chips" role="group" aria-label="Filtres rapides">
    <button class="chip is-active" type="button">Tous</button>
    <button class="chip" type="button">Mes prospects</button>
    <button class="chip" type="button">À relancer</button>
    <button class="chip" type="button">RDV</button>
    <button class="chip" type="button">Clients</button>
  </div>
  <button class="btn btn--secondary" type="button">{icon('filter')} Filtres <span class="badge badge--accent">3</span></button>
</div>

<div class="bulk-bar"><strong>2 sélectionnés</strong><div class="actions"><button class="btn btn--secondary btn--sm" type="button">Assigner</button><button class="btn btn--secondary btn--sm" type="button">Relancer</button><button class="btn btn--ghost btn--sm" type="button">{icon('download')} Exporter</button><button class="btn btn--link btn--sm" type="button">Tout désélectionner</button></div></div>

<div class="table-wrap">
  <table>
    <caption class="sr-only">Prospects du portefeuille</caption>
    <thead><tr><th scope="col"><input class="table-check" type="checkbox" aria-label="Tout sélectionner"></th><th scope="col">Prospect</th><th scope="col">Ville</th><th scope="col">Étape</th><th scope="col">Dernier contact</th><th scope="col">Relance</th><th scope="col">Propriétaire</th><th scope="col" class="num">Montant</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
    <tbody>
      <tr class="is-selected"><td><input class="table-check" type="checkbox" checked aria-label="Sélectionner Atelier Lumen"></td><td><div class="table-person"><span class="avatar avatar--sm">AL</span><span class="table-person-text"><span class="table-person-name">Atelier Lumen</span><span class="table-person-sub">Claire Morel</span></span></div></td><td>Lausanne</td><td><span class="badge badge--success">Qualifié</span></td><td>Hier</td><td><span class="badge badge--warning">Aujourd'hui</span></td><td><div class="table-person"><span class="avatar avatar--sm avatar--accent">AB</span><span class="table-person-sub">Aurélie</span></div></td><td class="num">12 400 €</td><td><button class="icon-btn" type="button" aria-label="Actions pour Atelier Lumen">{icon('more')}</button></td></tr>
      <tr class="is-selected"><td><input class="table-check" type="checkbox" checked aria-label="Sélectionner Nordwind Studio"></td><td><div class="table-person"><span class="avatar avatar--sm">NS</span><span class="table-person-text"><span class="table-person-name">Nordwind Studio</span><span class="table-person-sub">Marc Keller</span></span></div></td><td>Genève</td><td><span class="badge badge--info">Devis</span></td><td>22 oct.</td><td><span class="badge badge--outline">28 oct.</span></td><td><div class="table-person"><span class="avatar avatar--sm">CR</span><span class="table-person-sub">Camille</span></div></td><td class="num">8 900 €</td><td><button class="icon-btn" type="button" aria-label="Actions pour Nordwind Studio">{icon('more')}</button></td></tr>
      <tr><td><input class="table-check" type="checkbox" aria-label="Sélectionner Maison Cadence"></td><td><div class="table-person"><span class="avatar avatar--sm">MC</span><span class="table-person-text"><span class="table-person-name">Maison Cadence</span><span class="table-person-sub">Sophie Rochat</span></span></div></td><td>Nyon</td><td><span class="badge badge--warning">À relancer</span></td><td>18 oct.</td><td><span class="badge badge--danger">En retard</span></td><td><div class="table-person"><span class="avatar avatar--sm avatar--accent">AB</span><span class="table-person-sub">Aurélie</span></div></td><td class="num">4 200 €</td><td><button class="icon-btn" type="button" aria-label="Actions pour Maison Cadence">{icon('more')}</button></td></tr>
      <tr><td><input class="table-check" type="checkbox" aria-label="Sélectionner Helvetia Labs"></td><td><div class="table-person"><span class="avatar avatar--sm">HL</span><span class="table-person-text"><span class="table-person-name">Helvetia Labs</span><span class="table-person-sub">Nina Frei</span></span></div></td><td>Zurich</td><td><span class="badge badge--success">RDV</span></td><td>24 oct.</td><td><span class="badge badge--outline">27 oct.</span></td><td><div class="table-person"><span class="avatar avatar--sm">CR</span><span class="table-person-sub">Camille</span></div></td><td class="num">18 600 €</td><td><button class="icon-btn" type="button" aria-label="Actions pour Helvetia Labs">{icon('more')}</button></td></tr>
      <tr><td><input class="table-check" type="checkbox" aria-label="Sélectionner Studio Orbe"></td><td><div class="table-person"><span class="avatar avatar--sm">SO</span><span class="table-person-text"><span class="table-person-name">Studio Orbe</span><span class="table-person-sub">Luca Moret</span></span></div></td><td>Fribourg</td><td><span class="badge badge--outline">Nouveau</span></td><td>23 oct.</td><td><span class="badge badge--outline">30 oct.</span></td><td><div class="table-person"><span class="avatar avatar--sm avatar--accent">AB</span><span class="table-person-sub">Aurélie</span></div></td><td class="num">—</td><td><button class="icon-btn" type="button" aria-label="Actions pour Studio Orbe">{icon('more')}</button></td></tr>
      <tr><td><input class="table-check" type="checkbox" aria-label="Sélectionner Cobalt &amp; Co"></td><td><div class="table-person"><span class="avatar avatar--sm">CC</span><span class="table-person-text"><span class="table-person-name">Cobalt &amp; Co</span><span class="table-person-sub">Élodie Vion</span></span></div></td><td>Berne</td><td><span class="badge badge--success">Client</span></td><td>12 oct.</td><td><span class="badge badge--outline">—</span></td><td><div class="table-person"><span class="avatar avatar--sm">CR</span><span class="table-person-sub">Camille</span></div></td><td class="num">24 000 €</td><td><button class="icon-btn" type="button" aria-label="Actions pour Cobalt &amp; Co">{icon('more')}</button></td></tr>
    </tbody>
  </table>
</div>

<div class="pagination"><span>1–25 sur 1 248 prospects</span><div class="actions"><button class="btn btn--secondary btn--sm" type="button" disabled>{icon('arrow-left')} Précédent</button><button class="btn btn--secondary btn--sm" type="button">Suivant {icon('arrow-right')}</button></div></div>"""
    return head("Prospects", direction) + shell("Mes prospects", "agent", "Vendre / Mes prospects", content)


def pilotage(direction: str) -> str:
    content = page_header(
        "PILOTAGE · OCTOBRE 2026",
        "Pilotage",
        "Décider avec les chiffres, pas malgré eux.",
        '<a class="btn btn--secondary" href="#">Ce mois ' + icon('chevron-down') + '</a><a class="btn btn--primary" href="#">' + icon('download') + ' Exporter</a>',
    )
    content += f"""
<div class="tabs" role="tablist" aria-label="Vues du pilotage">
  <button class="tab is-active" role="tab" aria-selected="true" type="button">Synthèse</button>
  <button class="tab" role="tab" aria-selected="false" type="button">Qualité</button>
  <button class="tab" role="tab" aria-selected="false" type="button">Objectifs</button>
  <button class="tab" role="tab" aria-selected="false" type="button">Prévisionnel</button>
  <button class="tab" role="tab" aria-selected="false" type="button">Conversion</button>
</div>

<section class="pilotage-hero">
  <article class="card decision-card">
    <span class="badge badge--warning">Décision du jour</span>
    <h2>3 affaires représentent 62 % du pipeline à risque.</h2>
    <p class="muted">Les relancer cette semaine peut sécuriser 48 000 €.</p>
    <div class="actions"><a class="btn btn--primary" href="#">Voir les affaires</a><a class="btn btn--secondary" href="#">Analyser</a></div>
  </article>
  <aside class="card objectives-card">
    <span class="page-eyebrow">Objectifs du mois</span>
    <div class="objective"><div class="objective-head"><span>CA signé</span><strong class="mono">84 200 / 120 000 €</strong></div><div class="progress"><div class="progress-bar" style="--value:70%"></div></div><span class="hint">70 % de l'objectif</span></div>
    <div class="objective"><div class="objective-head"><span>RDV</span><strong class="mono">24 / 40</strong></div><div class="progress"><div class="progress-bar" style="--value:60%"></div></div><span class="hint">60 % de l'objectif</span></div>
    <div class="objective"><div class="objective-head"><span>Appels</span><strong class="mono">412 / 600</strong></div><div class="progress"><div class="progress-bar" style="--value:69%"></div></div><span class="hint">69 % de l'objectif</span></div>
  </aside>
</section>

<div class="grid grid-4 pilotage-kpis">
  {kpi('CA signé', '84 200 €', '<span class="delta delta--up">+12,4 %</span>', '38,46,42,58,52,66,71,84')}
  {kpi('Pipeline', '312 000 €', '18 affaires ouvertes', '62,58,66,61,72,68,76,81')}
  {kpi('Taux de conversion', '18,4 %', 'sur 30 jours', '44,48,46,52,55,58,56,64')}
  {kpi('RDV', '24', 'ce mois-ci', '20,28,25,36,33,42,46,52')}
</div>

<div class="pilotage-bottom">
  <article class="card funnel-card">
    <div class="card-header"><div><h2 class="card-title">Entonnoir de vente</h2><p class="card-subtitle">Prospects → signés · octobre 2026</p></div><span class="badge badge--outline">30 jours</span></div>
    <div class="card-body">
      <div class="funnel">
        <div class="funnel-row"><span>Prospects</span><div class="funnel-bar" style="width:100%"></div><strong class="mono">36 825</strong></div>
        <div class="funnel-row"><span>Contacts</span><div class="funnel-bar" style="width:62%"></div><strong class="mono">842</strong></div>
        <div class="funnel-row"><span>Qualifiés</span><div class="funnel-bar" style="width:38%"></div><strong class="mono">214</strong></div>
        <div class="funnel-row"><span>Devis</span><div class="funnel-bar" style="width:22%"></div><strong class="mono">68</strong></div>
        <div class="funnel-row"><span>Signés</span><div class="funnel-bar" style="width:12%"></div><strong class="mono">24</strong></div>
      </div>
      <p class="hint">Le point de fuite principal reste le passage contact → qualifié : 25 % des contacts deviennent qualifiés.</p>
    </div>
  </article>
  <aside class="card alerts-card">
    <div class="card-header"><h2 class="card-title">Alertes</h2><span class="badge badge--danger">6</span></div>
    <div class="card-body">
      <div class="alert-item"><span class="status-dot status-dot--danger" style="position:static"></span><div><strong>3 relances en retard</strong><br><span class="muted">Maison Cadence, Studio Orbe, Cobalt &amp; Co</span></div></div>
      <div class="alert-item"><span class="status-dot status-dot--warning" style="position:static"></span><div><strong>2 devis sans réponse</strong><br><span class="muted">Nordwind Studio, Helvetia Labs</span></div></div>
      <div class="alert-item"><span class="status-dot" style="position:static"></span><div><strong>1 agent bloqué</strong><br><span class="muted">Formation N1 incomplète</span></div></div>
      <a class="btn btn--secondary btn--sm" href="#">Ouvrir la supervision</a>
    </div>
  </aside>
</div>

<section class="section">
  <div class="section-head"><h2 class="section-title">Performance par agent</h2><a class="btn btn--link" href="#">Voir le détail</a></div>
  <div class="table-wrap">
    <table class="perf-table">
      <caption class="sr-only">Performance par agent</caption>
      <thead><tr><th scope="col">Agent</th><th scope="col" class="num">Appels</th><th scope="col" class="num">RDV</th><th scope="col" class="num">Affaires</th><th scope="col" class="num">CA</th><th scope="col" class="num">Taux</th></tr></thead>
      <tbody>
        <tr><td><div class="table-person"><span class="avatar avatar--sm avatar--accent">AB</span><span class="table-person-text"><span class="table-person-name">Aurélie Blindaeur</span><span class="table-person-sub">Genève</span></span></div></td><td class="num">128</td><td class="num">14</td><td class="num">6</td><td class="num">42 800 €</td><td class="num"><span class="badge badge--success">22 %</span></td></tr>
        <tr><td><div class="table-person"><span class="avatar avatar--sm">YB</span><span class="table-person-text"><span class="table-person-name">Yacine Bensmaïne</span><span class="table-person-sub">Lausanne</span></span></div></td><td class="num">96</td><td class="num">9</td><td class="num">3</td><td class="num">21 400 €</td><td class="num"><span class="badge badge--outline">16 %</span></td></tr>
        <tr><td><div class="table-person"><span class="avatar avatar--sm">CR</span><span class="table-person-text"><span class="table-person-name">Camille Roux</span><span class="table-person-sub">Genève</span></span></div></td><td class="num">64</td><td class="num">7</td><td class="num">2</td><td class="num">20 000 €</td><td class="num"><span class="badge badge--outline">14 %</span></td></tr>
      </tbody>
    </table>
  </div>
</section>"""
    return head("Pilotage", direction) + shell("Pilotage", "admin", "Pilotage / Pilotage", content)


def write_direction(direction: str) -> None:
    folder = MOCKUPS / f"direction-{direction}"
    folder.mkdir(parents=True, exist_ok=True)
    pages = {
        "login.html": login(direction),
        "today.html": today(direction),
        "phoning.html": phoning(direction),
        "contacts.html": contacts(direction),
        "pilotage.html": pilotage(direction),
    }
    for name, html in pages.items():
        (folder / name).write_text(html, encoding="utf-8")


if __name__ == "__main__":
    for direction in ("a", "b", "c"):
        write_direction(direction)
    print("15 pages écrites dans design/mockups/direction-{a,b,c}/")
