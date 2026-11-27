import React, { useState } from 'react';
import { NavLink, Link } from 'react-router-dom';
import { ScissorsIcon, MenuIcon, CloseIcon, SlidersIcon } from '../Icons/Icons';
import './Navbar.css';

const NAV_ITEMS = [
  { to: '/', label: 'Dashboard', end: true },
  { to: '/clips', label: 'Generated Clips' },
  { to: '/settings', label: 'Settings' },
];

export function Navbar({ clipsCount = 0 }) {
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <header className="navbar-wrapper">
      <div className="navbar-inner">
        <Link to="/" className="navbar-brand" onClick={() => setMobileOpen(false)}>
          <span className="navbar-logo-badge" aria-hidden="true">
            <ScissorsIcon size={18} />
          </span>
          <span className="navbar-brand-text">
            <span className="navbar-title">ClipForge AI</span>
            <span className="navbar-subtitle">Turn long videos into engaging Shorts</span>
          </span>
        </Link>

        <nav className="navbar-links" aria-label="Main navigation">
          {NAV_ITEMS.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                `navbar-link ${isActive ? 'navbar-link--active' : ''}`
              }
            >
              <span>{item.label}</span>
              {item.to === '/clips' && clipsCount > 0 && (
                <span className="navbar-count-pill">{clipsCount}</span>
              )}
            </NavLink>
          ))}
        </nav>

        <div className="navbar-actions">
          <Link
            to="/settings"
            className="navbar-profile-btn"
            aria-label="Open generation settings"
            title="Generation Settings"
          >
            <SlidersIcon size={15} className="navbar-profile-gear" />
            <span className="navbar-profile-meta">
              <span className="navbar-profile-name">Preferences</span>
              <span className="navbar-profile-role">No Login Required</span>
            </span>
          </Link>

          <button
            type="button"
            className="navbar-mobile-toggle"
            onClick={() => setMobileOpen((prev) => !prev)}
            aria-expanded={mobileOpen}
            aria-label={mobileOpen ? 'Close navigation menu' : 'Open navigation menu'}
          >
            {mobileOpen ? <CloseIcon size={20} /> : <MenuIcon size={20} />}
          </button>
        </div>
      </div>

      {mobileOpen && (
        <div className="navbar-mobile-drawer">
          <nav className="navbar-mobile-links" aria-label="Mobile navigation">
            {NAV_ITEMS.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) =>
                  `navbar-mobile-link ${isActive ? 'navbar-mobile-link--active' : ''}`
                }
              >
                <span>{item.label}</span>
                {item.to === '/clips' && clipsCount > 0 && (
                  <span className="navbar-count-pill">{clipsCount}</span>
                )}
              </NavLink>
            ))}
          </nav>
        </div>
      )}
    </header>
  );
}
