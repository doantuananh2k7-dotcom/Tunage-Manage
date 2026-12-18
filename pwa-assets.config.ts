import fs from "node:fs";
import {
  combinePresetAndAppleSplashScreens,
  defineConfig,
  minimal2023Preset,
} from "@vite-pwa/assets-generator/config";

const iconSource = fs.existsSync("public/brand/icon-source.png")
  ? "public/brand/icon-source.png"
  : "public/brand/icon-source.svg";

const losslessPng = {
  compressionLevel: 9,
  palette: false,
} as const;

export default defineConfig({
  headLinkOptions: {
    preset: "2023",
    resolveSvgName: () => "brand/icon-source.svg",
  },
  preset: combinePresetAndAppleSplashScreens(
    {
      ...minimal2023Preset,
      png: losslessPng,
      transparent: {
        ...minimal2023Preset.transparent,
        padding: 0,
      },
      maskable: {
        ...minimal2023Preset.maskable,
        padding: 0.2,
        resizeOptions: {
          background: "#0A1310",
          fit: "contain",
        },
      },
      apple: {
        ...minimal2023Preset.apple,
        padding: 0.08,
        resizeOptions: {
          background: "#0A1310",
          fit: "contain",
        },
      },
    },
    {
      padding: 0.3,
      png: losslessPng,
      resizeOptions: {
        background: "#F3F8F5",
        fit: "contain",
      },
      darkResizeOptions: {
        background: "#0A1310",
        fit: "contain",
      },
      linkMediaOptions: {
        log: false,
        addMediaScreen: true,
        basePath: "/",
        xhtml: false,
      },
    },
    [
      "iPhone 16 Pro Max",
      "iPhone 16 Pro",
      "iPhone 16 Plus",
      "iPhone 16",
      "iPhone 15 Pro Max",
      "iPhone 15 Pro",
      "iPhone 14 Pro Max",
      "iPhone 14 Pro",
      "iPhone 14",
      "iPhone 13 mini",
      "iPhone SE 4.7\"",
      "iPad Pro 13\"",
      "iPad Pro 11\"",
      "iPad Air 10.9\"",
    ],
  ),
  images: [iconSource],
});
