import type { Config } from "tailwindcss";

const config: Config = {
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        canvas: "#090B0E",
        surface: "#10141B",
        elevated: "#161B24",
        line: "#222A36",
        ink: "#F4F6F9",
        muted: "#8B95A7",
        accent: {
          DEFAULT: "#10B981",
          dim: "rgba(16, 185, 129, 0.12)",
          hover: "#0EA472",
        },
        warn: "#F59E0B",
        danger: "#F43F5E",
      },
      fontFamily: {
        sans: ["var(--font-geist-sans)", "system-ui", "sans-serif"],
        mono: ["var(--font-geist-mono)", "ui-monospace", "monospace"],
      },
    },
  },
  plugins: [],
};
export default config;
