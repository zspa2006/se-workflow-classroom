// Resolve explicit API aliases such as P=/v1/jobs, D=P/{id} without touching ordinary text.
export function expandApiPaths(text) {
  const paths = new Map();
  for (const [,key,value] of text.matchAll(/\b([A-Z][A-Z0-9_]*)\s*=\s*((?:[A-Z][A-Z0-9_]*)?\/[A-Za-z0-9_.{}:/-]+)/g)) {
    const slash=value.indexOf('/');
    const prefix=slash===0 ? '' : paths.get(value.slice(0,slash));
    if (prefix!==undefined) paths.set(key,prefix+value.slice(slash));
  }
  return text.replace(/\b(GET|POST|PUT|PATCH|DELETE)\s+([A-Z][A-Z0-9_]*)\b/g,
    (whole,method,key)=>paths.has(key) ? method+' '+paths.get(key) : whole);
}
