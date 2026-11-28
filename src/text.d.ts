// Files imported as text. Bun inlines them into the bundle, so the published
// package is a single file with the probe scripts and the skill inside it.
declare module "*.sh" {
  const text: string;
  export default text;
}
declare module "*.ps1" {
  const text: string;
  export default text;
}
declare module "*.md" {
  const text: string;
  export default text;
}
