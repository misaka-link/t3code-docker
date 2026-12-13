import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { DEFAULT_LOCALE, type SupportedLocale, type ThemeMode } from "@t3-docker/shared";
import { zhCN, type TranslationDict } from "./zh-CN";
import { enUS } from "./en-US";

const DICTS: Record<SupportedLocale, TranslationDict> = {
  "zh-CN": zhCN,
  "en-US": enUS,
};

export function syncBrowserT3ClientLanguage(bcp47Locale: string): void {
  try {
    const key = "t3code:client-settings:v1";
    const lower = bcp47Locale.trim().toLowerCase();
    let targetLang = "en";
    if (lower.startsWith("zh")) targetLang = "zh";
    else if (lower.startsWith("ja")) targetLang = "ja";
    else if (lower.startsWith("ko")) targetLang = "ko";
    else if (lower.startsWith("es")) targetLang = "es";
    else if (lower.startsWith("fr")) targetLang = "fr";
    else if (lower.startsWith("de")) targetLang = "de";
    else if (lower.startsWith("ru")) targetLang = "ru";
    else if (lower.startsWith("pl")) targetLang = "pl";
    else if (lower.startsWith("sv")) targetLang = "sv";
    else if (lower === "pt" || lower.startsWith("pt-") || lower.startsWith("pt_")) {
      targetLang = "pt-BR";
    }

    const raw = localStorage.getItem(key);
    let parsed: Record<string, unknown> = {};
    if (raw) {
      const candidate: unknown = JSON.parse(raw);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    }
    if (parsed.language === targetLang) return;
    localStorage.setItem(key, JSON.stringify({ ...parsed, language: targetLang }));
  } catch {
    // Ignore storage errors
  }
}

interface UiPreferencesContextValue {
  readonly locale: SupportedLocale;
  readonly t: TranslationDict;
  readonly setLocale: (next: SupportedLocale) => void;
  readonly theme: ThemeMode;
  readonly setTheme: (next: ThemeMode) => void;
}

const UiPreferencesContext = createContext<UiPreferencesContextValue | null>(null);

function safeLocalStorageGet(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeLocalStorageSet(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage quota or restricted storage environments
  }
}

export function UiPreferencesProvider(props: {
  readonly initialLocale?: SupportedLocale;
  readonly effectiveAppLocale?: string;
  readonly setupRequired?: boolean;
  readonly initialTheme?: ThemeMode;
  readonly children: ReactNode;
}) {
  const [locale, setLocaleState] = useState<SupportedLocale>(() => {
    return props.initialLocale ?? DEFAULT_LOCALE;
  });

  const [theme, setThemeState] = useState<ThemeMode>(() => {
    const saved = safeLocalStorageGet("t3gw_theme");
    if (saved === "dark" || saved === "light" || saved === "system") return saved;
    return props.initialTheme ?? "dark";
  });

  useEffect(() => {
    if (props.setupRequired === false && props.initialLocale) {
      setLocaleState(props.initialLocale);
      safeLocalStorageSet("t3gw_locale", props.initialLocale);
    }
  }, [props.setupRequired, props.initialLocale]);

  useEffect(() => {
    document.documentElement.lang = locale;
    const targetAppLocale =
      props.setupRequired === false && props.effectiveAppLocale ? props.effectiveAppLocale : locale;
    syncBrowserT3ClientLanguage(targetAppLocale);
  }, [locale, props.setupRequired, props.effectiveAppLocale]);

  useEffect(() => {
    const root = document.documentElement;
    const apply = (isDark: boolean) => {
      root.classList.toggle("dark", isDark);
    };
    if (theme === "system") {
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      apply(mql.matches);
      const handler = (e: MediaQueryListEvent) => apply(e.matches);
      mql.addEventListener("change", handler);
      return () => mql.removeEventListener("change", handler);
    }
    apply(theme === "dark");
    return undefined;
  }, [theme]);

  const setLocale = (next: SupportedLocale) => {
    setLocaleState(next);
    safeLocalStorageSet("t3gw_locale", next);
  };

  const setTheme = (next: ThemeMode) => {
    setThemeState(next);
    safeLocalStorageSet("t3gw_theme", next);
  };

  return (
    <UiPreferencesContext.Provider
      value={{
        locale,
        t: DICTS[locale],
        setLocale,
        theme,
        setTheme,
      }}
    >
      {props.children}
    </UiPreferencesContext.Provider>
  );
}

export function useUiPreferences(): UiPreferencesContextValue {
  const ctx = useContext(UiPreferencesContext);
  if (!ctx) {
    throw new Error("useUiPreferences must be used within UiPreferencesProvider");
  }
  return ctx;
}
