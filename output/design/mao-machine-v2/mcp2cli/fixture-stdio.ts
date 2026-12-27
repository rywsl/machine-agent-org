// Dedicated test server. Communicates only on stdio, uses no files or upstream services.
import {lines,parse} from "./common";
import {toolReply} from "./fixtures";
for await(const line of lines(Bun.stdin.stream())){
  if(!line.trim())continue;
  const response=toolReply(parse(line));
  if(response)await Bun.write(Bun.stdout,JSON.stringify(response)+"\n");
}
