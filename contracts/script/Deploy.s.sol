// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {AgentPolicyVault} from "../src/AgentPolicyVault.sol";

contract Deploy is Script {
    function run() external returns (AgentPolicyVault vault) {
        address usdcAddress = vm.envAddress("USDC_ADDRESS");
        address agentAddress = vm.envAddress("AGENT_ADDRESS");
        address merchantAddress = vm.envAddress("MERCHANT_ADDRESS");

        vm.startBroadcast();
        vault = new AgentPolicyVault(usdcAddress, agentAddress, merchantAddress);
        vm.stopBroadcast();

        // Note: Retrieve the real deployment block number from
        // contracts/broadcast/Deploy.s.sol/84532/run-latest.json or `cast receipt <txHash> blockNumber`.
        console2.log("VAULT_ADDRESS:", address(vault));
    }
}
