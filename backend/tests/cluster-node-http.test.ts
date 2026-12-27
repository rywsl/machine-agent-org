import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClusterNodeRegistry } from "../src/cluster-node-registry";
import { handleClusterNodeApi } from "../src/cluster-node-http";

test("cluster node HTTP routes protect membership and heartbeat credentials", async () => {
 const root=mkdtempSync(join(tmpdir(),"mao-cluster-node-http-")); const registry=new ClusterNodeRegistry(join(root,"nodes.sqlite")); const env={MAO_CLUSTER_ADMIN_TOKEN:"admin-token"};
 try {
  const inviteResponse=await handleClusterNodeApi(new Request("http://127.0.0.1/api/v1/cluster/nodes/invite",{method:"POST",headers:{authorization:"Bearer admin-token","content-type":"application/json"},body:JSON.stringify({clusterId:"cluster-a",expiresAt:new Date(Date.now()+60_000).toISOString(),allowedNodeId:"node-a"})}),registry,env);
  expect(inviteResponse.status).toBe(201);
  const invite=await inviteResponse.json() as any;
  const register=handleClusterNodeApi(new Request("http://127.0.0.1/api/v1/cluster/nodes/register",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({inviteToken:invite.token,nodeId:"node-a",endpoint:"http://127.0.0.1:1"})}),registry,env);
  const response = await register; { expect(response.status).toBe(201); const receipt=await response.json() as any; expect(receipt.node).toMatchObject({nodeId:"node-a",status:"active"});
   const beat=await handleClusterNodeApi(new Request("http://127.0.0.1/api/v1/cluster/nodes/heartbeat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({nodeId:"node-a",authToken:receipt.authToken})}),registry,env); expect(beat.status).toBe(200);
   const denied=await handleClusterNodeApi(new Request("http://127.0.0.1/api/v1/cluster/nodes",{method:"GET"}),registry,env); expect(denied.status).toBe(403);
  }
 } finally { registry.close(); rmSync(root,{recursive:true,force:true}); }
});
