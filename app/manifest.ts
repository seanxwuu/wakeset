import type { MetadataRoute } from "next";

// Lets the site be added to a phone's home screen, which is also what an
// iPhone needs before it will show a site's notifications.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "WakeSet",
    short_name: "WakeSet",
    description: "Build your own weekly workout routine, tick it off as you train, and track what you eat.",
    start_url: "/",
    display: "standalone",
    background_color: "#0d1014",
    theme_color: "#0d1014",
    icons: [{ src: "/icon.png", sizes: "512x512", type: "image/png" }, { src: "/apple-icon.png", sizes: "180x180", type: "image/png" }],
  };
}
