import { Injectable, signal } from '@angular/core';

export type Theme = 'light' | 'dark' | 'system';

const STORAGE_KEY = 'drivenest.theme';

@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly theme = signal<Theme>(this.read());
  private readonly systemDark = matchMedia('(prefers-color-scheme: dark)');

  constructor() {
    // Rendszer módban akkor is váltunk, ha közben a gépen állítják át
    this.systemDark.addEventListener('change', () => this.apply());
  }

  select(theme: Theme) {
    this.theme.set(theme);
    localStorage.setItem(STORAGE_KEY, theme);
    this.apply();
  }

  apply() {
    const dark = this.theme() === 'dark' || (this.theme() === 'system' && this.systemDark.matches);
    document.documentElement.classList.toggle('theme-dark', dark);
  }

  private read(): Theme {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  }
}
