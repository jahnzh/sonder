import { Fragment } from "react";
import { navigate } from "../navigation";
import { writeAddress } from "../routes";
import "./author-links.css";

/**
 * The authors of a book or series, each a link to the author's page (`#discover/author/<name>`). `current`: the author
 * whose page this is, who is not linked there. Unknown authors are not linked.
 */
export function AuthorLinks({ names, current }: { names: readonly string[]; current?: string }) {
  return names.map((value, index) => {
    const name = value.trim();
    const route = { name: "author", author: name } as const;
    const link = name.length >= 2 && name.length <= 150 && name !== current && !/^unknown( author)?$/i.test(name);
    return (
      <Fragment key={index}>
        {index > 0 && ", "}
        {link ? (
          <a className="author-link" href={writeAddress(route)} onClick={(event) => {
            if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            navigate(route);
          }}>{name}</a>
        ) : name}
      </Fragment>
    );
  });
}
