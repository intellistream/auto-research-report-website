// Bookmarks and published research citations keep their original fragment.
const route = location.hash.slice(1);
const target = new URL(import.meta.env.BASE_URL, location.origin);
target.hash = "/workloads" + (route && route !== "home" ? "/" + route : "");
location.replace(target.href);
