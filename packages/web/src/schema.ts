import { Type } from "typebox";
import { pageSize } from "./read.ts";

export const searchParameters = Type.Object({
  query: Type.String({ minLength: 1, description: "Describe the page you want in natural language, not only keywords." }),
  numResults: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, default: 5 })),
});

export const fetchParameters = Type.Object({
  url: Type.String({ minLength: 1 }),
  offset: Type.Optional(Type.Integer({ minimum: 0, default: 0, description: "Character offset to continue a long page." })),
});

export const searchDescription = "Search the web. Returns the title, URL, and key passages of each result. Use web_fetch to read a full page.";
export const fetchDescription = `Read a web page as text. Public pages come back as clean markdown; localhost and private-network pages come back raw. Returns up to ${pageSize} characters; a note gives the offset for the next part.`;
