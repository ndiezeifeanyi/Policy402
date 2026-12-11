// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {AgentPolicyVault} from "../src/AgentPolicyVault.sol";

contract MockUSDC {
    string public constant name = "USD Coin";
    string public constant symbol = "USDC";
    uint8 public constant decimals = 6;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "INSUFFICIENT_BALANCE");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "INSUFFICIENT_BALANCE");
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "INSUFFICIENT_ALLOWANCE");
        allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract AgentPolicyVaultTest is Test {
    MockUSDC internal usdc;
    AgentPolicyVault internal vault;

    address internal owner = address(this);
    address internal agent = makeAddr("agent");
    address internal merchant = makeAddr("merchant");
    address internal attacker = makeAddr("attacker");
    address internal newOwner = makeAddr("newOwner");
    address internal newAgent = makeAddr("newAgent");

    function setUp() public {
        vm.warp(1_700_000_000);
        usdc = new MockUSDC();
        vault = new AgentPolicyVault(address(usdc), agent, merchant);

        usdc.mint(owner, 100_000_000); // $100
        usdc.approve(address(vault), type(uint256).max);
    }

    function test_ConstructorRevertsOnZeroAddresses() public {
        vm.expectRevert(AgentPolicyVault.ZeroAddress.selector);
        new AgentPolicyVault(address(0), agent, merchant);

        vm.expectRevert(AgentPolicyVault.ZeroAddress.selector);
        new AgentPolicyVault(address(usdc), address(0), merchant);

        vm.expectRevert(AgentPolicyVault.ZeroAddress.selector);
        new AgentPolicyVault(address(usdc), agent, address(0));
    }

    function test_OnlyOwnerFunctionsRevertForUnauthorized() public {
        vm.startPrank(attacker);

        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker)
        );
        vault.deposit(100_000);

        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker)
        );
        vault.withdraw(100_000);

        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker)
        );
        vault.setPolicy(100_000, 1_000_000);

        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker)
        );
        vault.setFrozen(true);

        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker)
        );
        vault.setAgent(attacker);

        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker)
        );
        vault.setRecipientApproval(attacker, true);

        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker)
        );
        vault.renounceOwnership();

        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker)
        );
        vault.transferOwnership(attacker);

        vm.stopPrank();
    }

    function test_Ownable2StepTransferAndAccept() public {
        vault.transferOwnership(newOwner);
        assertEq(vault.owner(), owner);
        assertEq(vault.pendingOwner(), newOwner);

        vm.prank(newOwner);
        vault.acceptOwnership();

        assertEq(vault.owner(), newOwner);
        assertEq(vault.pendingOwner(), address(0));

        // Old owner loses access
        vm.expectRevert(
            abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, owner)
        );
        vault.setFrozen(true);

        // New owner has access
        vm.prank(newOwner);
        vault.setFrozen(true);
        assertTrue(vault.frozen());
    }

    function test_RenounceOwnershipDisabled() public {
        vm.expectRevert(AgentPolicyVault.OwnershipRenounceDisabled.selector);
        vault.renounceOwnership();
    }

    function test_DepositAndWithdrawEvenWhileFrozen() public {
        vm.expectRevert(AgentPolicyVault.ZeroAmount.selector);
        vault.deposit(0);

        vault.deposit(5_000_000);
        assertEq(usdc.balanceOf(address(vault)), 5_000_000);

        vault.setFrozen(true);

        vm.expectRevert(AgentPolicyVault.ZeroAmount.selector);
        vault.withdraw(0);

        vm.expectRevert(AgentPolicyVault.InsufficientVaultBalance.selector);
        vault.withdraw(5_000_001);

        uint256 beforeBal = usdc.balanceOf(owner);
        vault.withdraw(2_000_000);
        assertEq(usdc.balanceOf(owner), beforeBal + 2_000_000);
        assertEq(usdc.balanceOf(address(vault)), 3_000_000);
    }

    function test_ExecuteAgentPaymentSuccessAndEvent() public {
        vault.deposit(5_000_000);
        bytes32 reqId = keccak256("req-1");

        vm.expectEmit(true, true, false, true);
        emit AgentPolicyVault.AgentPaymentSettled(reqId, merchant, 100_000, block.timestamp);

        vm.prank(agent);
        vault.executeAgentPayment(merchant, 100_000, reqId);

        assertEq(usdc.balanceOf(merchant), 100_000);
        assertTrue(vault.settledRequests(reqId));

        (
            uint256 usdcBalance,
            uint256 _maxPerTx,
            uint256 _dailyLimit,
            uint256 spentToday,
            bool _frozen,
            address _agent,
            address _owner
        ) = vault.getVaultStatus();

        assertEq(usdcBalance, 4_900_000);
        assertEq(_maxPerTx, 250_000);
        assertEq(_dailyLimit, 5_000_000);
        assertEq(spentToday, 100_000);
        assertFalse(_frozen);
        assertEq(_agent, agent);
        assertEq(_owner, owner);
    }

    function test_ExecuteAgentPaymentRevertsAllGuards() public {
        vault.deposit(10_000_000);
        bytes32 req1 = keccak256("req-1");
        bytes32 req2 = keccak256("req-2");

        // NotAgent
        vm.prank(attacker);
        vm.expectRevert(AgentPolicyVault.NotAgent.selector);
        vault.executeAgentPayment(merchant, 100_000, req1);

        // VaultFrozen
        vault.setFrozen(true);
        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.VaultFrozen.selector);
        vault.executeAgentPayment(merchant, 100_000, req1);
        vault.setFrozen(false);

        // RecipientNotWhitelisted
        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.RecipientNotWhitelisted.selector);
        vault.executeAgentPayment(attacker, 100_000, req1);

        // ZeroAmount
        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.ZeroAmount.selector);
        vault.executeAgentPayment(merchant, 0, req1);

        // ExceedsPerTxLimit
        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.ExceedsPerTxLimit.selector);
        vault.executeAgentPayment(merchant, 250_001, req1);

        // RequestAlreadySettled (checked even when daily cap is already full)
        vault.setPolicy(250_000, 250_000);
        vm.prank(agent);
        vault.executeAgentPayment(merchant, 250_000, req1);

        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.RequestAlreadySettled.selector);
        vault.executeAgentPayment(merchant, 100_000, req1);

        // ExceedsDailyLimit on a fresh requestId
        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.ExceedsDailyLimit.selector);
        vault.executeAgentPayment(merchant, 1, req2);

        // InsufficientVaultBalance
        uint256 bal = usdc.balanceOf(address(vault));
        vault.withdraw(bal);
        vault.setPolicy(250_000, 5_000_000);
        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.InsufficientVaultBalance.selector);
        vault.executeAgentPayment(merchant, 100_000, req2);
    }

    function test_PolicyAndZeroAddressGuards() public {
        vm.expectRevert(AgentPolicyVault.InvalidLimits.selector);
        vault.setPolicy(0, 1_000_000);

        vm.expectRevert(AgentPolicyVault.InvalidLimits.selector);
        vault.setPolicy(300_000, 299_999);

        vm.expectRevert(AgentPolicyVault.ZeroAddress.selector);
        vault.setAgent(address(0));

        vm.expectRevert(AgentPolicyVault.ZeroAddress.selector);
        vault.setRecipientApproval(address(0), true);
    }

    function test_DailyBucketResetAndUnfreezeAndAgentRotation() public {
        vault.deposit(10_000_000);
        vault.setPolicy(250_000, 250_000);

        vm.prank(agent);
        vault.executeAgentPayment(merchant, 250_000, keccak256("day1"));

        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.ExceedsDailyLimit.selector);
        vault.executeAgentPayment(merchant, 100_000, keccak256("day1-over"));

        // Warp +1 day -> UTC bucket resets
        vm.warp(block.timestamp + 1 days);
        vm.prank(agent);
        vault.executeAgentPayment(merchant, 250_000, keccak256("day2"));

        // Freeze -> Unfreeze restores payments
        vault.setFrozen(true);
        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.VaultFrozen.selector);
        vault.executeAgentPayment(merchant, 100_000, keccak256("frozen-try"));

        vault.setFrozen(false);
        vm.warp(block.timestamp + 1 days);
        vm.prank(agent);
        vault.executeAgentPayment(merchant, 100_000, keccak256("unfrozen-ok"));

        // Agent rotation revokes old agent and grants new agent
        vault.setAgent(newAgent);
        vm.prank(agent);
        vm.expectRevert(AgentPolicyVault.NotAgent.selector);
        vault.executeAgentPayment(merchant, 100_000, keccak256("old-agent"));

        vm.prank(newAgent);
        vault.executeAgentPayment(merchant, 100_000, keccak256("new-agent"));
        assertEq(usdc.balanceOf(merchant), 700_000);
    }

    function testFuzz_DailyCapNeverExceeded(uint256[] memory amounts) public {
        uint256 initialBalance = 100_000_000;
        vault.deposit(initialBalance);

        uint256 len = amounts.length;
        if (len > 25) {
            len = 25;
        }

        uint256 day = block.timestamp / 1 days;
        uint256 maxTx = vault.maxPerTx();
        uint256 totalSpent = 0;

        for (uint256 i = 0; i < len; i++) {
            uint256 amt = bound(amounts[i], 1, maxTx);
            bytes32 reqId = bytes32(i + 1);

            vm.prank(agent);
            try vault.executeAgentPayment(merchant, amt, reqId) {
                totalSpent += amt;
            } catch {}
        }

        assertLe(vault.spentByDay(day), vault.dailyLimit());
        assertEq(usdc.balanceOf(address(vault)), initialBalance - totalSpent);
    }
}
