// Runs last in the build. iPhones before iOS 16.4 ignore screen sizes written
// the short way, as (width<=560px), and would get the desktop layout. This puts
// back (max-width:560px). It's a separate step because jampack 0.35 always
// writes the short form and ignores its own `browserslist` setting.
import { readFile, readdir, writeFile } from "node:fs/promises";

const dist = new URL("../dist/", import.meta.url);
const files = await readdir(dist, { recursive: true });

for (const file of files.filter(name => /\.(css|html)$/.test(name))) {
  const url = new URL(file, dist);
  const before = await readFile(url, "utf8");
  const after = before.replace(/@media[^{]*/g, query =>
    query
      .replace(/\(width\s*<=\s*([\d.]+[a-z]+)\)/g, "(max-width:$1)")
      .replace(/\(width\s*>=\s*([\d.]+[a-z]+)\)/g, "(min-width:$1)")
  );
  if (after !== before) await writeFile(url, after);
}
