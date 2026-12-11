// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title AgentPolicyVault
/// @notice Onchain spend-policy vault enforcing per-tx, UTC daily-bucket, and recipient whitelist limits for an AI agent.
contract AgentPolicyVault is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    error NotAgent();
    error VaultFrozen();
    error RecipientNotWhitelisted();
    error ExceedsPerTxLimit();
    error ExceedsDailyLimit();
    error RequestAlreadySettled();
    error InsufficientVaultBalance();
    error ZeroAddress();
    error ZeroAmount();
    error InvalidLimits();
    error OwnershipRenounceDisabled();

    IERC20 public immutable usdc;

    address public agent;
    uint256 public maxPerTx;
    uint256 public dailyLimit;
    bool public frozen;

    mapping(address => bool) public approvedRecipients;
    mapping(uint256 => uint256) public spentByDay;
    mapping(bytes32 => bool) public settledRequests;

    event Deposited(address indexed from, uint256 amount);
    event Withdrawn(address indexed to, uint256 amount);
    event PolicyUpdated(uint256 newMaxPerTx, uint256 newDailyLimit);
    event FreezeUpdated(bool isFrozen);
    event AgentUpdated(address indexed oldAgent, address indexed newAgent);
    event RecipientApprovalUpdated(address indexed recipient, bool approved);
    event AgentPaymentSettled(
        bytes32 indexed requestId,
        address indexed recipient,
        uint256 amount,
        uint256 timestamp
    );

    constructor(
        address _usdc,
        address _agent,
        address _initialMerchant
    ) Ownable(msg.sender) {
        if (_usdc == address(0) || _agent == address(0) || _initialMerchant == address(0)) {
            revert ZeroAddress();
        }

        usdc = IERC20(_usdc);
        agent = _agent;
        maxPerTx = 250_000; // $0.25 USDC (6 decimals)
        dailyLimit = 5_000_000; // $5.00 USDC (6 decimals)
        approvedRecipients[_initialMerchant] = true;

        emit AgentUpdated(address(0), _agent);
        emit RecipientApprovalUpdated(_initialMerchant, true);
    }

    /// @notice Disabled to prevent accidentally stranding funds without an owner.
    function renounceOwnership() public view override onlyOwner {
        revert OwnershipRenounceDisabled();
    }

    function deposit(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, amount);
    }

    /// @notice Withdrawals remain available even when the vault is frozen.
    function withdraw(uint256 amount) external onlyOwner nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (usdc.balanceOf(address(this)) < amount) revert InsufficientVaultBalance();
        usdc.safeTransfer(msg.sender, amount);
        emit Withdrawn(msg.sender, amount);
    }

    function setPolicy(uint256 _maxPerTx, uint256 _dailyLimit) external onlyOwner {
        if (_maxPerTx == 0 || _dailyLimit < _maxPerTx) revert InvalidLimits();
        maxPerTx = _maxPerTx;
        dailyLimit = _dailyLimit;
        emit PolicyUpdated(_maxPerTx, _dailyLimit);
    }

    function setFrozen(bool _frozen) external onlyOwner {
        frozen = _frozen;
        emit FreezeUpdated(_frozen);
    }

    function setAgent(address _agent) external onlyOwner {
        if (_agent == address(0)) revert ZeroAddress();
        address oldAgent = agent;
        agent = _agent;
        emit AgentUpdated(oldAgent, _agent);
    }

    function setRecipientApproval(address recipient, bool approved) external onlyOwner {
        if (recipient == address(0)) revert ZeroAddress();
        approvedRecipients[recipient] = approved;
        emit RecipientApprovalUpdated(recipient, approved);
    }

    function executeAgentPayment(
        address recipient,
        uint256 amount,
        bytes32 requestId
    ) external nonReentrant {
        if (msg.sender != agent) revert NotAgent();
        if (frozen) revert VaultFrozen();
        if (settledRequests[requestId]) revert RequestAlreadySettled();
        if (!approvedRecipients[recipient]) revert RecipientNotWhitelisted();
        if (amount == 0) revert ZeroAmount();
        if (amount > maxPerTx) revert ExceedsPerTxLimit();

        uint256 day = block.timestamp / 1 days;
        if (spentByDay[day] + amount > dailyLimit) revert ExceedsDailyLimit();
        if (usdc.balanceOf(address(this)) < amount) revert InsufficientVaultBalance();

        spentByDay[day] += amount;
        settledRequests[requestId] = true;

        usdc.safeTransfer(recipient, amount);
        emit AgentPaymentSettled(requestId, recipient, amount, block.timestamp);
    }

    function getVaultStatus()
        external
        view
        returns (
            uint256 usdcBalance,
            uint256 _maxPerTx,
            uint256 _dailyLimit,
            uint256 spentToday,
            bool _frozen,
            address _agent,
            address _owner
        )
    {
        uint256 day = block.timestamp / 1 days;
        return (
            usdc.balanceOf(address(this)),
            maxPerTx,
            dailyLimit,
            spentByDay[day],
            frozen,
            agent,
            owner()
        );
    }
}
