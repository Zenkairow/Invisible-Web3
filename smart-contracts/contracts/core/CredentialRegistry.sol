// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721URIStorage} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title CredentialRegistry
 * @notice ERC-721 + ERC-5192 Soulbound verifiable credentials with EIP-712 replay-protected
 *         gasless minting (nonce + deadline + chainId + contract bound) and issuer revocation.
 */
contract CredentialRegistry is ERC721URIStorage, EIP712, AccessControl {
    using ECDSA for bytes32;

    bytes32 public constant ISSUER_ROLE = keccak256("ISSUER_ROLE");
    bytes4 private constant IERC5192_INTERFACE_ID = 0xb45a3c0e;

    bytes32 public constant MINT_TYPEHASH = keccak256(
        "MintCredential(address to,bytes32 credentialType,string metadataURI,uint256 nonce,uint256 deadline)"
    );

    uint256 private _nextTokenId = 1;

    struct CredentialMeta {
        bytes32 credentialType;
        uint64 issuedAt;
        bool revoked;
        bytes32 revokeReasonHash;
    }

    mapping(uint256 => CredentialMeta) public credentials;
    mapping(address => mapping(uint256 => bool)) public usedNonces;

    event Locked(uint256 tokenId);
    event CredentialIssued(
        uint256 indexed tokenId,
        address indexed recipient,
        bytes32 indexed credentialType,
        string metadataURI
    );
    event CredentialRevoked(uint256 indexed tokenId, bytes32 reasonHash);

    error ZeroAddress();
    error SoulboundNonTransferable();
    error SignatureExpired(uint256 deadline);
    error NonceAlreadyUsed(address to, uint256 nonce);
    error UnauthorizedIssuer(address recovered);
    error TokenDoesNotExist(uint256 tokenId);
    error AlreadyRevoked(uint256 tokenId);

    constructor(address admin, address issuer)
        ERC721("Invisible Web3 Credential", "IW3-CRED")
        EIP712("InvisibleWeb3CredentialRegistry", "2")
    {
        if (admin == address(0) || issuer == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ISSUER_ROLE, issuer);
    }

    function locked(uint256 tokenId) external view returns (bool) {
        if (_ownerOf(tokenId) == address(0)) revert TokenDoesNotExist(tokenId);
        return true;
    }

    function mintWithPermit(
        address to,
        bytes32 credentialType,
        string calldata metadataURI,
        uint256 nonce,
        uint256 deadline,
        bytes calldata issuerSignature
    ) external returns (uint256 tokenId) {
        if (to == address(0)) revert ZeroAddress();
        if (block.timestamp > deadline) revert SignatureExpired(deadline);
        if (usedNonces[to][nonce]) revert NonceAlreadyUsed(to, nonce);

        bytes32 structHash = keccak256(
            abi.encode(
                MINT_TYPEHASH,
                to,
                credentialType,
                keccak256(bytes(metadataURI)),
                nonce,
                deadline
            )
        );
        address recovered = _hashTypedDataV4(structHash).recover(issuerSignature);
        if (!hasRole(ISSUER_ROLE, recovered)) {
            revert UnauthorizedIssuer(recovered);
        }

        usedNonces[to][nonce] = true;
        tokenId = _nextTokenId++;
        _safeMint(to, tokenId);
        _setTokenURI(tokenId, metadataURI);
        credentials[tokenId] = CredentialMeta({
            credentialType: credentialType,
            issuedAt: uint64(block.timestamp),
            revoked: false,
            revokeReasonHash: bytes32(0)
        });

        emit Locked(tokenId);
        emit CredentialIssued(tokenId, to, credentialType, metadataURI);
    }

    function revoke(uint256 tokenId, bytes32 reasonHash) external onlyRole(ISSUER_ROLE) {
        if (_ownerOf(tokenId) == address(0)) revert TokenDoesNotExist(tokenId);
        CredentialMeta storage meta = credentials[tokenId];
        if (meta.revoked) revert AlreadyRevoked(tokenId);
        meta.revoked = true;
        meta.revokeReasonHash = reasonHash;
        emit CredentialRevoked(tokenId, reasonHash);
    }

    function isValid(uint256 tokenId) external view returns (bool) {
        if (_ownerOf(tokenId) == address(0)) return false;
        return !credentials[tokenId].revoked;
    }

    function _update(address to, uint256 tokenId, address auth)
        internal
        override
        returns (address)
    {
        address from = _ownerOf(tokenId);
        if (from != address(0) && to != address(0)) {
            revert SoulboundNonTransferable();
        }
        return super._update(to, tokenId, auth);
    }

    function supportsInterface(bytes4 interfaceId)
        public
        view
        override(ERC721URIStorage, AccessControl)
        returns (bool)
    {
        return interfaceId == IERC5192_INTERFACE_ID || super.supportsInterface(interfaceId);
    }
}
