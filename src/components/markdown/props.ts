/**
 * react-markdown hands every custom component an extra `node` prop (the mdast
 * node). It is not a DOM attribute, and spreading it writes
 * `node="[object Object]"` onto the element in the live DOM - drop it before
 * forwarding the remaining props to the real tag.
 */
export const withoutNode = ({ node: _node, ...rest }: any) => rest;
