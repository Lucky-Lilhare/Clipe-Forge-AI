import React from 'react';
import { SparklesIcon } from '../Icons/Icons';
import './Hero.css';

export function Hero() {
  return (
    <section className="hero-section">
      <div className="hero-eyebrow">
        <SparklesIcon size={14} />
        <span>AI Video Repurposing Studio</span>
      </div>
      <h1 className="hero-heading">Turn YouTube Videos Into Shorts</h1>
      <p className="hero-description">
        Paste a YouTube video link and let AI find the most engaging moments for short-form content.
      </p>
    </section>
  );
}
