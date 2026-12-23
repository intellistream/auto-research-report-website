import {esc} from "./shared.js";

export function links(rows){
  return '<div class="site-line task-paths">'+rows.map(([key,name])=>'<a href="#'+esc(key)+'">'+esc(name)+' →</a>').join("")+'</div>';
}
