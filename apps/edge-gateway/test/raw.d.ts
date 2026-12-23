/** A file imported as its text, so a test can hold the code against what is really installed or configured. */
declare module '*?raw' {
  const text: string;
  export default text;
}
